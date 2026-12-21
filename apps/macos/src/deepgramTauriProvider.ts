import { invoke as tauriInvoke } from '@tauri-apps/api/core';
import type { SecretStore, TranscriptionBackend, TranscriptionResult } from '@verba/core';
import { validateTranscript, deleteApiKeyIfUnchanged, REPLACED_DEEPGRAM_API_KEY_MESSAGE, API_KEY_STORAGE_KEY, truncateKeyterms, fallbackKeyterms, DEEPGRAM_KEYTERM_LIMIT_MARKER, resolveApiKey, INVALID_DEEPGRAM_API_KEY_MESSAGE } from '@verba/core';

// Keep in sync with `DEEPGRAM_UNAUTHORIZED` in
// `../src-tauri/src/transcribe.rs` — there is no shared type across the
// Rust/TypeScript IPC boundary to enforce this, so a drift here silently
// breaks the invalid-key recovery path below (the key is never cleared).
const UNAUTHORIZED_SENTINEL = 'deepgram_unauthorized';

/**
 * Shown when the invalid Deepgram key is pinned by the environment. Deleting the
 * Keychain entry can't recover here — `EnvAwareSecretStore.get()` reads the env
 * var first, so the next attempt would resolve the same bad key and skip the
 * re-prompt. The user must fix the variable, so say so explicitly.
 */
export const ENV_PINNED_DEEPGRAM_API_KEY_MESSAGE =
	'The Deepgram API key from the environment (VERBA_DEEPGRAM_API_KEY / DEEPGRAM_API_KEY) is invalid. Unset or correct that variable and restart Verba.';

/**
 * Key prompt; `signal` (from {@link DeepgramTauriProvider.prepareApiKey}) aborts
 * with the controller's key-prep timeout. A plain core `ApiKeyPrompt` fits too.
 */
export type DeepgramKeyPrompt = (signal?: AbortSignal) => Promise<string | undefined>;

/** Matches the shape of `@tauri-apps/api/core`'s `invoke`, narrowed to what this class needs. */
type Invoke = <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>;

/**
 * Deepgram transcription for the macOS app, calling a native Rust command
 * (`deepgram_transcribe`) instead of `@deepgram/sdk`.
 *
 * `@verba/core`'s `DeepgramProvider` cannot run here: `@deepgram/sdk`'s
 * `AbstractRestClient` constructor throws unconditionally in any browser-like
 * environment (Tauri's WebView included) unless a `proxy` option is
 * configured — before a custom `fetch` implementation ever gets a chance to
 * run. The actual HTTP call happens in Rust (`src-tauri/src/transcribe.rs`),
 * which has no such restriction (CORS is a browser concept, not a native-HTTP
 * one). This class implements the same `TranscriptionBackend` contract as the
 * SDK-based provider, so the rest of `@verba/core` (glossary handling via
 * `CleanupService`, the pipeline) is unaffected. Key-storage and
 * keyterm-truncation logic are shared with `DeepgramProvider` via
 * `@verba/core` rather than duplicated here.
 */
export class DeepgramTauriProvider implements TranscriptionBackend {
	readonly name = 'Deepgram Transcription (native)';
	private readonly secretStorage: SecretStore;
	private readonly promptForApiKey: DeepgramKeyPrompt;
	private readonly invoke: Invoke;
	private language: string;
	/** Key resolved by {@link prepareApiKey}, consumed by the next {@link transcribe}. */
	private preparedApiKey: string | undefined;
	/** Audio seconds of the last successful (billed) request; see {@link takeBilledAudioSec}. */
	private billedAudioSec: number | undefined;
	/**
	 * The last keyterm list Deepgram rejected as over its limit (VERBA-82),
	 * joined by newlines: the same list then goes out as its fallback at once,
	 * so a fixed glossary does not upload every dictation twice.
	 */
	private rejectedKeyterms: string | undefined;

	/**
	 * @param invoke Defaults to the real Tauri `invoke`. Injectable so tests
	 *   can exercise this class's logic (unauthorized-key recovery, error
	 *   formatting) without a Tauri runtime.
	 * @param language Deepgram `language` value ("multi" or a specific code like
	 *   "de"). Defaults to "multi".
	 */
	constructor(
		secretStorage: SecretStore,
		promptForApiKey: DeepgramKeyPrompt,
		invoke: Invoke = tauriInvoke,
		language: string = 'multi',
	) {
		this.secretStorage = secretStorage;
		this.promptForApiKey = promptForApiKey;
		this.invoke = invoke;
		this.language = language;
	}

	/**
	 * Resolves the API key ahead of {@link transcribe} and keeps it for the next
	 * call only. Lets the controller resolve it outside the transcribe timeout (a
	 * Keychain access dialog or the key prompt waits on the user), and keeps a
	 * key whose Keychain save failed usable for that call instead of prompting twice.
	 * `signal` is handed to the prompt, so a flow that already timed out (e.g.
	 * while a slow Keychain dialog was open) opens no late form.
	 */
	async prepareApiKey(signal?: AbortSignal): Promise<void> {
		this.preparedApiKey = await resolveApiKey(this.secretStorage, () => this.promptForApiKey(signal), API_KEY_STORAGE_KEY);
	}

	/**
	 * The key for a continuous session (VERBA-65), which streams over its own
	 * native socket: stored, or asked for exactly as before a dictation.
	 */
	async liveApiKey(signal?: AbortSignal): Promise<string> {
		return resolveApiKey(this.secretStorage, () => this.promptForApiKey(signal), API_KEY_STORAGE_KEY);
	}

	/**
	 * Deepgram refused `usedKey` for a continuous session: forget it, as after a
	 * refused dictation — unless it was replaced meanwhile (VERBA-64 key
	 * window), then the new key stays — and return the message to show.
	 */
	async rejectApiKey(usedKey: string): Promise<string> {
		if (!await deleteApiKeyIfUnchanged(this.secretStorage, API_KEY_STORAGE_KEY, usedKey)) {
			return REPLACED_DEEPGRAM_API_KEY_MESSAGE;
		}
		return this.invalidKeyMessage();
	}

	/**
	 * Returns and clears the audio length Deepgram billed for the last request
	 * (VERBA-51 cost tracking). Set as soon as Deepgram answered successfully —
	 * also when the transcript then turns out empty (`NoSpeechError`), since
	 * Deepgram bills that call too. `undefined` if no billed request happened
	 * since the last take (failed or cancelled calls are not billed).
	 */
	takeBilledAudioSec(): number | undefined {
		const sec = this.billedAudioSec;
		this.billedAudioSec = undefined;
		return sec;
	}

	/** Updates the Deepgram language used by subsequent transcriptions. */
	setLanguage(language: string): void {
		this.language = language;
	}

	/**
	 * @param signal Optional AbortSignal. An abort *before* dispatch rejects with
	 *   an `AbortError` without invoking the command; a mid-flight abort fires the
	 *   `cancel_request` command so the native `deepgram_transcribe` reqwest is
	 *   stopped instead of running to its 30s timeout and still billing Deepgram
	 *   (TF-521, mirroring `anthropicTauriFetch`).
	 */
	async transcribe(source: string, glossary?: string[], signal?: AbortSignal): Promise<TranscriptionResult> {
		if (signal?.aborted) {
			throw new DOMException('The operation was aborted.', 'AbortError');
		}

		const apiKey = this.preparedApiKey
			?? await resolveApiKey(this.secretStorage, this.promptForApiKey, API_KEY_STORAGE_KEY);
		this.preparedApiKey = undefined;
		const primary = glossary?.length ? truncateKeyterms(glossary) : [];
		const signature = primary.join('\n');
		const knownToFail = primary.length > 0 && this.rejectedKeyterms === signature;
		// Rust sends `fallbackKeyterms` once if Deepgram rejects `keyterms` as over
		// its limit (VERBA-82); a list known to fail goes out as its fallback, without retry.
		const keyterms = knownToFail ? fallbackKeyterms(primary) : primary;
		const fallback = knownToFail || primary.length === 0 ? null : fallbackKeyterms(primary);

		const requestId = crypto.randomUUID();
		// A dispatched Tauri `invoke` can't be cancelled, so on abort fire
		// `cancel_request(requestId)` to stop the native reqwest. Fire-and-forget;
		// the abandoned transcription may reject, which the caller tolerates.
		const onAbort = (): void => { void this.invoke('cancel_request', { requestId }).catch(() => {}); };
		signal?.addEventListener('abort', onAbort, { once: true });

		let result: TranscriptionResult & { audioDurationSec?: number; keytermFallback?: boolean };
		try {
			result = await this.invoke<TranscriptionResult & { audioDurationSec?: number; keytermFallback?: boolean }>('deepgram_transcribe', {
				apiKey,
				audioPath: source,
				keyterms,
				fallbackKeyterms: fallback,
				language: this.language,
				requestId,
			});
		} catch (err: unknown) {
			if (err === UNAUTHORIZED_SENTINEL || (err instanceof Error && err.message === UNAUTHORIZED_SENTINEL)) {
				if (!await deleteApiKeyIfUnchanged(this.secretStorage, API_KEY_STORAGE_KEY, apiKey)) {
					throw new Error(REPLACED_DEEPGRAM_API_KEY_MESSAGE);
				}
				throw new Error(await this.invalidKeyMessage());
			}
			const detail = err instanceof Error ? err.message : String(err);
			// Also remembered when the retry failed (or no retry ran), so the next
			// dictation does not upload the rejected list again (VERBA-82).
			if (primary.length > 0 && detail.toLowerCase().includes(DEEPGRAM_KEYTERM_LIMIT_MARKER)) {
				this.rejectedKeyterms = signature;
			}
			throw new Error(detail.startsWith('Transcription failed:') ? detail : `Transcription failed: ${detail}`);
		} finally {
			signal?.removeEventListener('abort', onAbort);
		}

		if (result.keytermFallback) {
			this.rejectedKeyterms = signature;
		}
		// Before validating: an empty transcript (NoSpeechError) was billed too.
		if (typeof result.audioDurationSec === 'number' && result.audioDurationSec > 0) {
			this.billedAudioSec = result.audioDurationSec;
		}
		return { text: validateTranscript(result.text), detectedLanguage: result.detectedLanguage };
	}

	/**
	 * Chooses the invalid-key message after the Keychain entry has been cleared.
	 * If a key STILL resolves, it comes from the environment (the Keychain was
	 * just emptied), so the generic "will re-prompt" message would be misleading
	 * — the user is stuck until they fix the env var.
	 */
	private async invalidKeyMessage(): Promise<string> {
		try {
			if (await this.secretStorage.get(API_KEY_STORAGE_KEY)) {
				return ENV_PINNED_DEEPGRAM_API_KEY_MESSAGE;
			}
		} catch {
			// Fall through to the generic message if the store can't be probed.
		}
		return INVALID_DEEPGRAM_API_KEY_MESSAGE;
	}
}
