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
import { keytermTruncation } from './keytermTruncation';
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

/**
 * Model version pinned for `language=multi` pre-recorded requests (VERBA-74).
 *
 * Since 2026-10-23 `nova-3` + `multi` serves a 55-language model that, in our
 * tests, drops one language of a recording that switches languages (an
 * English-then-German clip came back German only, whatever the order, pauses,
 * `language_hint` or word counts). Deepgram keeps the previous 10-language
 * model pinnable by `version`; it returns both parts. Fixed languages (`de`,
 * `en`, …) are not pinned. Mirrored by `MULTI_BATCH_VERSION` in the macOS
 * app's `transcribe.rs` (test-checked). Streaming (continuous dictation) is
 * not pinned. A request Deepgram rejects because of the pin is retried once
 * without it (VERBA-78, {@link isVersionRejection}).
 */
export const DEEPGRAM_MULTI_BATCH_VERSION = '2026-01-27.9107';

/**
 * Whether a Deepgram error means the pinned model version was refused
 * (VERBA-78): status 400/403/404 and a message naming the model or version
 * ("No such model/version combination found", "Project does not have access
 * to the requested model"). A withdrawn model was seen as a 403, which must
 * not be taken for an invalid key. 401, 429, 5xx and errors without a status
 * (network) are never a version rejection. Mirrored by `is_version_rejection`
 * in the macOS app's `transcribe.rs`.
 */
export function isVersionRejection(error: unknown): boolean {
	const err = error as { status?: unknown; message?: unknown } | null | undefined;
	if (err?.status !== 400 && err?.status !== 403 && err?.status !== 404) {
		return false;
	}
	if (isKeytermLimitError(error)) {
		return false;
	}
	return typeof err.message === 'string' && /model|version/i.test(err.message);
}

/** Prompts the host user for a Deepgram API key. Returns undefined if cancelled. */
export type ApiKeyPrompt = () => Promise<string | undefined>;

/**
 * Deepgram's keyterm limit: "Key Terms are limited to 500 tokens per request",
 * counted across all keyterms. A pre-recorded request over the limit fails with
 * HTTP 400 ("Keyterm limit exceeded. The maximum number of tokens across all
 * keyterms is 500."), a streaming connection is refused at the handshake —
 * Deepgram does not trim the list itself, so an over-long list costs the whole
 * dictation.
 * Source: https://developers.deepgram.com/docs/keyterm (read 2026-12-21).
 */
export const DEEPGRAM_KEYTERM_TOKEN_LIMIT = 500;

/**
 * The budget `truncateKeyterms` and `fallbackKeyterms` fill: below the hard
 * limit, because both estimates are fitted to measurements, not to Deepgram's
 * (unpublished) tokenizer.
 */
export const KEYTERM_TOKEN_BUDGET = 480;

/**
 * Estimate of the tokens one keyterm costs against
 * {@link DEEPGRAM_KEYTERM_TOKEN_LIMIT}, fitted to real glossaries (VERBA-82):
 * 5 tokens per term, 0.4 per ASCII letter or digit, 1 per other UTF-8 byte;
 * less per term for a fixed, measured `language` (VERBA-83, see below).
 *
 * Deepgram does not publish its tokenizer. Measured against the live
 * pre-recorded API (Nova-3, `language=multi`, 2026-12-21; largest prefix of
 * distinct terms that still returns 200), this estimate on a budget of 480
 * sends (sent / measured maximum):
 *
 * - this repository's `.verba-glossary.json`: 40 / 49 (shuffled 41 / 50);
 * - camelCase identifiers from the TypeScript sources: 45 / 51, 42 / 52;
 * - snake_case identifiers from the Rust sources: 35 / 44;
 * - English dictionary words: 53 / 66; German UI words: 52 / 72;
 * - multi-word documentation headings: 31 / 42;
 * - 102 common acronyms (`AWS`, `JWT`, `K8s`, …): 69 / 78.
 *
 * Real words and identifiers cost about 0.2–0.35 tokens per character. A
 * random string costs up to 0.8 (see {@link estimateKeytermTokensConservative}),
 * which this estimate cannot tell from an identifier: such a list may exceed
 * the limit. Deepgram then rejects the request ({@link isKeytermLimitError})
 * and every Deepgram path sends it once more with {@link fallbackKeyterms}.
 * Never loosen this further without re-measuring: every rejection uploads the
 * audio twice.
 *
 * The numbers above are for the unpinned `multi` model (streaming, or after a
 * refused {@link DEEPGRAM_MULTI_BATCH_VERSION}), whose tokenizer costs most for
 * real words and identifiers (digits, long uppercase strings and CJK cost more
 * with `de` and `es`). For {@link MEASURED_KEYTERM_LANGUAGES} the estimate is
 * 2 tokens per term, 0.45 per ASCII letter or digit and 1 per other byte
 * (VERBA-83, live 2026-12-22; streaming maxima spot-checked for `de` and `en`,
 * identical): above the cost of real terms, below that of random strings.
 * Sent / measured maximum for `de`, `en` (other lists than above; on these,
 * `multi` sends 40, 46, 22, 55 and 18):
 *
 * - this repository's `.verba-glossary.json`: 46 / 69, 81;
 * - camelCase identifiers: 59 / 73, 94; long snake_case names: 24 / 29, 35;
 * - English dictionary words: 76 / 108, 125; multi-word headings: 20 / 32, 37;
 * - the 102 acronyms: all / all.
 *
 * Every other `language` (`multi`, `auto`, unmeasured or absent) keeps the
 * `multi` estimate.
 */
export function estimateKeytermTokens(term: string, language?: string): number {
	const { alphanumeric, otherBytes } = countKeytermChars(term);
	return isMeasuredKeytermLanguage(language)
		? 2 + Math.ceil(alphanumeric * 0.45) + otherBytes
		: 5 + Math.ceil(alphanumeric * 0.4) + otherBytes;
}

/**
 * Languages whose keyterm cost was measured (VERBA-83). `de-CH`, `en-US` and
 * `en-GB` measured the same as `de` and `en`; regions of `es` and `fr` are
 * assumed to behave alike, so only the base language counts.
 */
const MEASURED_KEYTERM_LANGUAGES: ReadonlySet<string> = new Set(['de', 'en', 'es', 'fr']);

function isMeasuredKeytermLanguage(language: string | undefined): boolean {
	return language !== undefined && MEASURED_KEYTERM_LANGUAGES.has(language.split('-')[0].toLowerCase());
}

/**
 * Upper estimate of the tokens one keyterm costs, at or above every measured
 * case (VERBA-76): 5 tokens per term, 0.8 per ASCII letter or digit, 1 per
 * other UTF-8 byte. Used for the retry list ({@link fallbackKeyterms}), so a
 * list built with it is not expected to be rejected.
 *
 * Measured against the live pre-recorded API (Nova-3, VERBA-76, 2026-12-21),
 * by finding the largest list of distinct terms that still returns 200:
 *
 * - every term has a fixed cost of about 4–5 tokens before its text
 *   (3-letter terms: at most 75 fit, 5-letter: 62, 10-letter: 44);
 * - random ASCII letters cost about 0.73 tokens per character (20-letter: 27
 *   fit, 40-letter: 15), uppercase no more (10: 47, 40: 17,
 *   `SCREAMING_SNAKE` of 40: 16), digits less (10: 55, 40: 23);
 * - punctuation, emoji and other non-ASCII text cost up to about 1 token per
 *   UTF-8 byte (`a.-/@+_#:`: 39 fit; a letter + 30 punctuation: 15; `äöü` + 7
 *   letters: 44, like 10 ASCII letters);
 * - `language=multi` without a version pin costs the most for letters: the same 10-letter
 *   list fits 44 times, 58–61 times with `de`/`en` and 63 times with the
 *   pinned `multi` model (VERBA-83). Deepgram dedupes repeated terms.
 *
 * Not split by language: for `de`, `en`, `es` and `fr` it stays at or below
 * every measured maximum too (tightest: 40 digits with `es`, 12 / 12).
 */
export function estimateKeytermTokensConservative(term: string): number {
	const { alphanumeric, otherBytes } = countKeytermChars(term);
	return 5 + Math.ceil(alphanumeric * 0.8) + otherBytes;
}

function countKeytermChars(term: string): { alphanumeric: number; otherBytes: number } {
	let alphanumeric = 0;
	let otherBytes = 0;
	for (const char of term) {
		if (/[A-Za-z0-9]/.test(char)) {
			alphanumeric++;
		} else {
			otherBytes += utf8Length(char);
		}
	}
	return { alphanumeric, otherBytes };
}

/** UTF-8 byte length of one code point (TextEncoder-free, so it runs everywhere core runs). */
function utf8Length(char: string): number {
	const codePoint = char.codePointAt(0) ?? 0;
	if (codePoint < 0x80) { return 1; }
	if (codePoint < 0x800) { return 2; }
	if (codePoint < 0x10000) { return 3; }
	return 4;
}

/**
 * Truncates glossary terms to fit Deepgram's keyterm token limit
 * ({@link KEYTERM_TOKEN_BUDGET}, estimated by {@link estimateKeytermTokens}).
 * Terms are kept in the given order (the glossary lists important terms first,
 * VERBA-70), so the first term that no longer fits ends the list.
 *
 * `language` is the transcription language sent to Deepgram; a fixed, measured
 * one fits more terms (VERBA-83).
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
export function truncateKeyterms(glossary: string[], language?: string): string[] {
	const { keyterms, tokenCount } = fillKeytermBudget(glossary, (term) => estimateKeytermTokens(term, language));
	if (keyterms.length < glossary.length) {
		console.log(
			`[Verba] Glossary truncated: ${keyterms.length}/${glossary.length} terms sent as keyterms (${tokenCount} estimated tokens, budget ${KEYTERM_TOKEN_BUDGET})`
		);
	}
	return keyterms;
}

/**
 * The shorter list to send once after Deepgram rejected `keyterms` (the
 * result of {@link truncateKeyterms}) as over its limit (VERBA-82): the
 * prefix of `keyterms` that fits {@link KEYTERM_TOKEN_BUDGET} by
 * {@link estimateKeytermTokensConservative}. If that keeps every term — the
 * conservative estimate was wrong too — the first half instead, so the retry
 * always sends fewer terms (for a single term: none, so the dictation still
 * goes through, only without keyterms).
 */
export function fallbackKeyterms(keyterms: string[]): string[] {
	const conservative = fillKeytermBudget(keyterms, estimateKeytermTokensConservative).keyterms;
	return conservative.length < keyterms.length
		? conservative
		: keyterms.slice(0, Math.floor(keyterms.length / 2));
}

/** The longest prefix of `terms` whose estimated tokens fit {@link KEYTERM_TOKEN_BUDGET}. */
export function fillKeytermBudget(
	terms: string[],
	estimate: (term: string) => number
): { keyterms: string[]; tokenCount: number } {
	const keyterms: string[] = [];
	let tokenCount = 0;
	for (const term of terms) {
		const estimated = estimate(term);
		if (tokenCount + estimated > KEYTERM_TOKEN_BUDGET) {
			break;
		}
		keyterms.push(term);
		tokenCount += estimated;
	}
	return { keyterms, tokenCount };
}

/**
 * Text of Deepgram's error for a keyterm list over
 * {@link DEEPGRAM_KEYTERM_TOKEN_LIMIT} ("Bad Request: Keyterm limit exceeded.
 * The maximum number of tokens across all keyterms is 500.", live 2026-12-21:
 * in `err_msg` of the pre-recorded 400 and of the streaming handshake's 400,
 * and in its `dg-error` header). Matched case-insensitively. Mirrored by
 * `KEYTERM_LIMIT_MARKER` in the macOS app's `transcribe.rs` (test-checked).
 */
export const DEEPGRAM_KEYTERM_LIMIT_MARKER = 'keyterm limit exceeded';

/**
 * Shown when Deepgram rejected the keyterms even after the retry with
 * {@link fallbackKeyterms} (VERBA-82): says what the user can change.
 */
export const KEYTERM_LIMIT_MESSAGE =
	'Deepgram rejected the glossary as over its keyterm limit (Keyterm limit exceeded), even after shortening the list. Remove or shorten glossary terms: long, random-looking terms and punctuation cost the most.';

/**
 * Whether a Deepgram error means the keyterm list was over the limit
 * (VERBA-82): status 400 and {@link DEEPGRAM_KEYTERM_LIMIT_MARKER} in the
 * message. The SDK's `DeepgramApiError` carries the response body as its
 * message (no URL, so a glossary term cannot fake it).
 */
export function isKeytermLimitError(error: unknown): boolean {
	const err = error as { status?: unknown; message?: unknown } | null | undefined;
	return err?.status === 400
		&& typeof err.message === 'string'
		&& err.message.toLowerCase().includes(DEEPGRAM_KEYTERM_LIMIT_MARKER);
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

const isNonEmptyString = (value: unknown): value is string => typeof value === 'string' && value !== '';

/** Words per language, in order of precedence on a tie (see {@link majorityLanguage}). Malformed input counts as absent. */
function languageWordCounts(languages: unknown, words: unknown): Map<string, number> {
	const listed: string[] = Array.isArray(languages) ? languages.filter(isNonEmptyString) : [];
	const counts = new Map(listed.map(language => [language, 0]));
	if (counts.size === 1) {
		return counts;
	}
	for (const word of Array.isArray(words) ? words : []) {
		const language = (word as { language?: unknown } | null)?.language;
		if (isNonEmptyString(language)) {
			counts.set(language, (counts.get(language) ?? 0) + 1);
		}
	}
	return counts;
}

/**
 * The language most words of a recording were spoken in (VERBA-79), from
 * Deepgram's `languages` list and the `language` tags of its `words`. Exactly
 * one listed language wins, whatever the word tags say. Otherwise a tie
 * goes to the language listed first, without a list to the one spoken first.
 * Without usable word tags it is the first listed one (Deepgram documents the
 * list as sorted by word count). `undefined` when neither names a language.
 */
export function majorityLanguage(languages: unknown, words: unknown): string | undefined {
	let best: [string, number] | undefined;
	for (const entry of languageWordCounts(languages, words)) {
		if (!best || entry[1] > best[1]) {
			best = entry;
		}
	}
	return best?.[0];
}

/** The parts of a Deepgram result channel that name its language. */
interface LanguageChannel {
	detected_language?: unknown;
	alternatives?: Array<{ languages?: unknown; words?: unknown }>;
}

/**
 * The main language of a Deepgram pre-recorded result channel.
 *
 * With `language=multi` Deepgram sends no channel-level `detected_language`;
 * it lists the languages on the alternative instead (`languages`) and tags
 * each word (`words[].language`); either may be absent (VERBA-74). Several
 * languages → the one with the most words ({@link majorityLanguage}). Without
 * either source: the channel's `detected_language` (sent only with
 * `detect_language`), else `undefined`.
 *
 * Mirrored by `language_word_counts` in the macOS app's `transcribe.rs`; its
 * test repeats these cases by hand, so keep both in step.
 */
export function detectedLanguageOf(channel: unknown): string | undefined {
	const ch = channel as LanguageChannel | undefined;
	const alternative = ch?.alternatives?.[0];
	return majorityLanguage(alternative?.languages, alternative?.words)
		?? (isNonEmptyString(ch?.detected_language) ? ch.detected_language : undefined);
}

/** True when a Deepgram result channel names more than one language (VERBA-79). */
export function mixesLanguages(channel: unknown): boolean {
	const alternative = (channel as LanguageChannel | undefined)?.alternatives?.[0];
	return languageWordCounts(alternative?.languages, alternative?.words).size > 1;
}

export class DeepgramProvider implements TranscriptionBackend {
	readonly name = 'Deepgram Transcription';
	private _client: any = null;
	private _language: string = 'auto';
	/** Set once Deepgram refused the version pin (VERBA-78): later `multi` requests go out unpinned. */
	private _pinRefused = false;
	/**
	 * The last keyterm list Deepgram rejected as over its limit (VERBA-82),
	 * with its language (VERBA-83), joined by newlines: the same list is then
	 * sent as its fallback at once.
	 */
	private _rejectedKeyterms: string | undefined;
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
		// No `detect_language` with `multi`: detection overrides `language` and
		// collapses a code-switching recording to one language (VERBA-74).
		const language = this._language === 'auto' ? 'multi' : this._language;
		const keyterms = glossary?.length ? truncateKeyterms(glossary, language) : [];

		let response: any;
		let keytermsSent: number;
		try {
			({ response, keytermsSent } = await this.requestWithKeytermFallback(client, audioBuffer, language, keyterms));
		} catch (err: unknown) {
			// A 403 refusing the model (the retry, or a fixed language) is not a bad key (VERBA-78).
			if (err instanceof Error && ((err as any).status === 401 || (err as any).status === 403) && !isVersionRejection(err)) {
				this._client = null;
				const deleted = await deleteApiKeyIfUnchanged(this.secretStorage, API_KEY_STORAGE_KEY, apiKey);
				throw new Error(deleted ? INVALID_DEEPGRAM_API_KEY_MESSAGE : REPLACED_DEEPGRAM_API_KEY_MESSAGE);
			}
			if (isKeytermLimitError(err)) {
				throw new Error(`Transcription failed: ${KEYTERM_LIMIT_MESSAGE}`);
			}
			const detail = err instanceof Error ? err.message : String(err);
			throw new Error(`Transcription failed: ${detail}`);
		}

		// Deepgram SDK returns { result, error } union — check for error response
		if (response?.error) {
			const errMsg = response.error?.message || JSON.stringify(response.error);
			throw new Error(`Transcription failed: ${isKeytermLimitError(response.error) ? KEYTERM_LIMIT_MESSAGE : errMsg}`);
		}

		if (!response?.result) {
			console.error('[Verba] Deepgram response has no result:', JSON.stringify(response, null, 2).substring(0, 500));
			throw new Error('Transcription failed: Deepgram returned no result');
		}

		const channel = response.result.results?.channels?.[0];
		const rawText = channel?.alternatives?.[0]?.transcript || '';
		const detectedLanguage = detectedLanguageOf(channel);
		console.log(`[Verba] Deepgram raw response (${rawText.length} chars, lang=${detectedLanguage ?? 'unknown'}): ${rawText.substring(0, 200)}`);

		const truncation = keytermTruncation(keytermsSent, glossary?.length ?? 0);
		return {
			text: validateTranscript(rawText),
			detectedLanguage,
			...(mixesLanguages(channel) ? { mixedLanguages: true as const } : {}),
			...(truncation ? { keytermTruncation: truncation } : {}),
		};
	}

	/**
	 * Request options for one attempt. The version pin is read per attempt, so
	 * a retry after a refused pin goes out unpinned.
	 */
	private options(language: string, keyterms: string[]): Record<string, unknown> {
		return {
			model: 'nova-3',
			language,
			smart_format: true,
			...(language === 'multi' && !this._pinRefused ? { version: DEEPGRAM_MULTI_BATCH_VERSION } : {}),
			...(keyterms.length ? { keyterm: keyterms } : {}),
		};
	}

	/**
	 * Sends the request with `keyterms`; if Deepgram rejects them as over its
	 * limit ({@link isKeytermLimitError}), sends it once more with
	 * {@link fallbackKeyterms} (VERBA-82). A rejected list is remembered, so
	 * later dictations with the same glossary and language send the fallback at once instead
	 * of uploading the audio twice. Each attempt may also take the version
	 * retry (VERBA-78), but that one happens once per provider, so a
	 * transcription makes at most three requests. Only the last request's
	 * response is returned, so the cost is counted at most once, together with
	 * the number of keyterms that request carried (VERBA-84).
	 */
	private async requestWithKeytermFallback(
		client: any,
		audio: Uint8Array,
		language: string,
		keyterms: string[]
	): Promise<{ response: any; keytermsSent: number }> {
		const signature = [language, ...keyterms].join('\n');
		const knownToFail = keyterms.length > 0 && this._rejectedKeyterms === signature;
		const send = async (terms: string[]) => ({
			response: await this.requestWithVersionFallback(client, audio, this.options(language, terms)),
			keytermsSent: terms.length,
		});
		if (keyterms.length === 0 || knownToFail) {
			return send(knownToFail ? fallbackKeyterms(keyterms) : keyterms);
		}

		let rejection: unknown;
		try {
			const sent = await send(keyterms);
			if (!isKeytermLimitError(sent.response?.error)) {
				return sent;
			}
			rejection = sent.response.error;
		} catch (err: unknown) {
			if (!isKeytermLimitError(err)) {
				throw err;
			}
			rejection = err;
		}

		const retry = fallbackKeyterms(keyterms);
		console.warn(
			`[Verba] Deepgram rejected ${keyterms.length} keyterms as over its limit (${String((rejection as { message?: unknown }).message).substring(0, 200)}); retrying once with ${retry.length}`
		);
		this._rejectedKeyterms = signature;
		return send(retry);
	}

	/**
	 * Sends the request; if it carried the version pin and Deepgram refused
	 * that version ({@link isVersionRejection}), sends it once more without
	 * `version` (the behaviour before VERBA-74). The SDK reports API errors in
	 * the `{ error }` union and may also throw, so both are checked. Only the
	 * response of the request that is kept is returned, so its cost is counted
	 * once.
	 */
	private async requestWithVersionFallback(
		client: any,
		audio: Uint8Array,
		options: Record<string, unknown>
	): Promise<any> {
		const send = (opts: Record<string, unknown>) => client.listen.prerecorded.transcribeFile(audio, opts);
		if (!('version' in options)) {
			return send(options);
		}

		let rejection: unknown;
		try {
			const response = await send(options);
			if (!isVersionRejection(response?.error)) {
				return response;
			}
			rejection = response.error;
		} catch (err: unknown) {
			if (!isVersionRejection(err)) {
				throw err;
			}
			rejection = err;
		}

		const { status, message } = rejection as { status: number; message: string };
		console.warn(
			`[Verba] Deepgram refused model version ${String(options.version)} (${status}: ${message.substring(0, 200)}); retrying once without version`
		);
		// Remembered for this provider, so a later dictation does not upload the audio twice.
		this._pinRefused = true;
		const unpinned = { ...options };
		delete unpinned.version;
		return send(unpinned);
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
