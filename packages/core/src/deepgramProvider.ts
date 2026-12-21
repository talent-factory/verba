/**
 * DeepgramProvider — portable cloud transcription via the Deepgram Nova-3
 * pre-recorded API.
 *
 * Part of `@verba/core`: no `vscode`, no `fs`, no `child_process`. Audio bytes
 * arrive through an injected {@link AudioBytesReader}, and the API-key prompt is
 * an injected callback, so this runs unchanged on the VS Code extension, a Tauri
 * app, or a mobile host.
 */

import { SecretStore, AudioBytesReader, deleteApiKeyIfUnchanged } from './adapters';
import { TranscriptionBackend, TranscriptionResult, validateTranscript } from './transcription';

/** Keychain/secret-store key the Deepgram API key is persisted under. */
export const API_KEY_STORAGE_KEY = 'verba.deepgramApiKey';

/**
 * User-facing message shown after an invalid key is detected and cleared, so
 * every Deepgram-backed provider (SDK-based or a native REST reimplementation
 * like the macOS app's) reports the same recovery instructions.
 */
export const INVALID_DEEPGRAM_API_KEY_MESSAGE =
	'Invalid Deepgram API key. It has been removed — you will be prompted again on next use.';

/** A 401 for a key that was replaced while the request ran: the new key is kept. */
export const REPLACED_DEEPGRAM_API_KEY_MESSAGE =
	'The Deepgram API key used for this dictation was rejected. A new key has been saved since — please try again.';

// Lazy-load @deepgram/sdk so the module can be imported in environments that
// resolve the SDK differently (and to mirror the pattern used elsewhere).
function getDeepgramSdk(): typeof import('@deepgram/sdk') {
	return require('@deepgram/sdk');
}

/** The slice of Node's `Buffer` used by {@link toSdkAudioSource}. */
interface NodeBufferStatics {
	isBuffer(value: unknown): boolean;
	from(arrayBuffer: ArrayBufferLike, byteOffset: number, length: number): Uint8Array;
}

/**
 * Normalizes the bytes an {@link AudioBytesReader} returned into a source
 * `@deepgram/sdk` accepts (VERBA-60).
 *
 * The SDK's `transcribeFile` takes a file source only if `Buffer.isBuffer()`
 * holds (or it is a read stream); a plain `Uint8Array` — the type the reader
 * contract allows — is rejected with "Unknown transcription source type"
 * before any request is sent (the VERBA-55 bug in `verba_transcribe`). A
 * plain `Uint8Array` is wrapped as a `Buffer` view over the same memory (no
 * copy); a `Buffer` passes through unchanged.
 *
 * `Buffer` is looked up on `globalThis` so core keeps no hard Node dependency
 * and stays importable in a WebView. Without `Buffer` the bytes pass through
 * unchanged: such hosts cannot use the SDK path (in a browser-like environment
 * the SDK refuses to run without a `proxy` option; see `deepgramTauriProvider.ts`).
 */
function toSdkAudioSource(bytes: Uint8Array): Uint8Array {
	const NodeBuffer = (globalThis as { Buffer?: NodeBufferStatics }).Buffer;
	if (!NodeBuffer || NodeBuffer.isBuffer(bytes)) {
		return bytes;
	}
	return NodeBuffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

/** Prompts the host user for a Deepgram API key. Returns undefined if cancelled. */
export type ApiKeyPrompt = () => Promise<string | undefined>;

/**
 * Truncates glossary terms to fit within Deepgram's 500-token keyterm budget.
 * Terms are kept in the given order (the glossary lists important terms first,
 * VERBA-70), so the first term that no longer fits ends the list. Token count
 * is estimated using character length (BPE ≈ 1 token per 3 characters), with a
 * safety margin.
 *
 * Terms are passed as they are: Nova-3's `keyterm` takes no weight or
 * intensifier, and a suffix such as `:2` would be read as part of the term.
 * Priority is the only lever, which is why the order matters.
 *
 * Exported as a standalone, SDK/DOM-free function so any Deepgram-backed
 * provider (this class, or a native reimplementation like the macOS app's
 * `DeepgramTauriProvider`) shares the exact same truncation logic instead of
 * maintaining a hand-copied duplicate that can silently drift.
 */
export function truncateKeyterms(glossary: string[]): string[] {
	const MAX_TOKENS = 200; // Very conservative — Deepgram's BPE tokenizer counts significantly more than char/3 estimate; hard limit is 500
	const keyterms: string[] = [];
	let tokenCount = 0;

	for (const term of glossary) {
		// BPE tokenizers produce roughly 1 token per 3 characters (conservative)
		const estimated = Math.max(1, Math.ceil(term.length / 3));
		if (tokenCount + estimated > MAX_TOKENS) {
			break;
		}
		keyterms.push(term);
		tokenCount += estimated;
	}

	if (keyterms.length < glossary.length) {
		console.log(
			`[Verba] Glossary truncated: ${keyterms.length}/${glossary.length} terms sent as keyterms (${tokenCount} estimated tokens, limit ${MAX_TOKENS})`
		);
	}

	return keyterms;
}

/**
 * Resolves the Deepgram API key: returns the stored key if present, otherwise
 * prompts the host user and persists the result. Shared by every
 * Deepgram-backed provider for the same reason as {@link truncateKeyterms}.
 *
 * @throws {Error} when the user cancels the prompt (no key stored yet).
 */
export async function resolveApiKey(
	secretStorage: SecretStore,
	promptForApiKey: ApiKeyPrompt,
	storageKey: string = API_KEY_STORAGE_KEY
): Promise<string> {
	const stored = await secretStorage.get(storageKey);
	if (stored) {
		return stored;
	}

	const key = await promptForApiKey();
	if (!key) {
		throw new Error('Deepgram API key required for transcription.');
	}

	await secretStorage.store(storageKey, key);
	return key;
}

export class DeepgramProvider implements TranscriptionBackend {
	readonly name = 'Deepgram Transcription';
	private _client: any = null;
	private _language: string = 'auto';
	private readonly secretStorage: SecretStore;
	private readonly readAudioFile: AudioBytesReader;
	private readonly promptForApiKey: ApiKeyPrompt;

	/**
	 * @param secretStorage Secure store for the Deepgram API key.
	 * @param readAudioFile Reads raw audio bytes from a source. Injected so core
	 *   stays free of `fs` — the host supplies the filesystem/handle logic.
	 * @param promptForApiKey Host callback to obtain a key when none is stored.
	 */
	constructor(secretStorage: SecretStore, readAudioFile: AudioBytesReader, promptForApiKey: ApiKeyPrompt) {
		this.secretStorage = secretStorage;
		this.readAudioFile = readAudioFile;
		this.promptForApiKey = promptForApiKey;
	}

	/** Sets the transcription language. `'auto'` uses Deepgram's multilingual mode. */
	setLanguage(language: string): void {
		this._language = language;
	}

	async transcribe(source: string, glossary?: string[]): Promise<TranscriptionResult> {
		const apiKey = await this.getApiKey();
		const client = this.getClient(apiKey);

		const audioBuffer = toSdkAudioSource(await this.readAudioFile(source));
		const isAutoLanguage = this._language === 'auto';
		const options: Record<string, unknown> = {
			model: 'nova-3',
			language: isAutoLanguage ? 'multi' : this._language,
			smart_format: true,
			...(isAutoLanguage ? { detect_language: true } : {}),
		};

		if (glossary?.length) {
			options.keyterm = truncateKeyterms(glossary);
		}

		let response: any;
		try {
			response = await client.listen.prerecorded.transcribeFile(audioBuffer, options);
		} catch (err: unknown) {
			if (err instanceof Error && ((err as any).status === 401 || (err as any).status === 403)) {
				this._client = null;
				const deleted = await deleteApiKeyIfUnchanged(this.secretStorage, API_KEY_STORAGE_KEY, apiKey);
				throw new Error(deleted ? INVALID_DEEPGRAM_API_KEY_MESSAGE : REPLACED_DEEPGRAM_API_KEY_MESSAGE);
			}
			const detail = err instanceof Error ? err.message : String(err);
			throw new Error(`Transcription failed: ${detail}`);
		}

		// Deepgram SDK returns { result, error } union — check for error response
		if (response?.error) {
			const errMsg = response.error?.message || JSON.stringify(response.error);
			throw new Error(`Transcription failed: ${errMsg}`);
		}

		if (!response?.result) {
			console.error('[Verba] Deepgram response has no result:', JSON.stringify(response, null, 2).substring(0, 500));
			throw new Error('Transcription failed: Deepgram returned no result');
		}

		const channel = response.result.results?.channels?.[0];
		const rawText = channel?.alternatives?.[0]?.transcript || '';
		const detectedLanguage: string | undefined = channel?.detected_language || undefined;
		console.log(`[Verba] Deepgram raw response (${rawText.length} chars, lang=${detectedLanguage ?? 'unknown'}): ${rawText.substring(0, 200)}`);

		return { text: validateTranscript(rawText), detectedLanguage };
	}

	private async getApiKey(): Promise<string> {
		return resolveApiKey(this.secretStorage, this.promptForApiKey, API_KEY_STORAGE_KEY);
	}

	private getClient(apiKey: string): any {
		if (!this._client) {
			const { createClient } = getDeepgramSdk();
			this._client = createClient(apiKey);
		}
		return this._client;
	}
}
