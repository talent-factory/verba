import {
	cleanupContextFor,
	CleanupService,
	cleanupProviderKind,
	NoSpeechError,
	type KeytermTruncation,
	type ResolvedConfig,
	type Template,
	isLanguageCode,
	type TranscriptionBackend,
	cleanupLanguageContext,
} from '@verba/core';

import { promises as fs } from 'node:fs';

import { missingKeyMessage, type KeyName } from './secrets';

/** Base transcription timeout; grows with the file size (`transcribeTimeoutFor`). */
export const TRANSCRIBE_TIMEOUT_MS = 60_000;
/** Extra time per started MiB of audio (upload plus processing of long files). */
export const TRANSCRIBE_MS_PER_MIB = 2_000;
export const CLEANUP_TIMEOUT_MS = 30_000;

/** CleanupService that never prompts: stdin is the protocol (or the key pipe). */
export class McpCleanupService extends CleanupService {
	protected override async promptForApiKey(): Promise<string | undefined> {
		throw new Error(missingKeyMessage('anthropic'));
	}
}

/** The parts of core's DeepgramProvider the tool needs. */
export interface Transcriber extends TranscriptionBackend {
	setLanguage(language: string): void;
}

/** The parts of core's CleanupService the tool needs. */
export interface Cleanup {
	setGlossary(terms: string[]): void;
	setExpansions(expansions: ResolvedConfig['expansions']): void;
	process(input: string, context?: Parameters<CleanupService['process']>[1], signal?: AbortSignal): Promise<string>;
}

export interface TranscribeRequest {
	/** Already validated real path of the audio file. */
	file: string;
	template?: string;
	cleanup?: boolean;
	language?: string;
}

export interface TranscribeResult {
	/** The final text: cleaned if cleanup ran and succeeded, else the raw transcript. */
	text: string;
	rawTranscript: string;
	cleaned: boolean;
	template?: string;
	detectedLanguage?: string;
	warnings: string[];
}

export interface TranscribeDeps {
	config: ResolvedConfig;
	glossary: string[];
	transcriber: Transcriber;
	cleanup: Cleanup;
	/** Used instead of `cleanup` with `cleanup.provider: "local"` (VERBA-15). */
	localCleanup?: Cleanup;
	transcribeTimeoutMs?: number;
	cleanupTimeoutMs?: number;
	/**
	 * Reads the named keys before any timer starts and resolves the ones that
	 * are available. With `--keychain` a read can wait for the user's answer to
	 * the access dialog; inside the transcription/cleanup timeouts that wait
	 * would count as an API timeout. The source caches what it read.
	 */
	prepareKeys?: (names: KeyName[]) => Promise<Set<KeyName>>;
}

/** Accepts `multi`, `auto` and BCP-47-like codes (`de`, `en-US`, `es-419`, `zh-Hant-TW`). */
const LANGUAGE = /^(multi|auto|[a-z]{2,3}(-[A-Za-z0-9]{1,8})*)$/;

/**
 * Language hint for the cleanup prompt: the agent's `language` when core
 * accepts it as a code (else its primary subtag), for
 * `multi`/`auto` the detected language (none for a mixed recording). Core drops anything that is not `isLanguageCode`.
 */
export function cleanupLanguage(requested: string, detected: string | undefined): string | undefined {
	if (requested === 'multi' || requested === 'auto') {
		return detected;
	}
	if (isLanguageCode(requested)) {
		return requested;
	}
	const primary = requested.split('-')[0];
	return isLanguageCode(primary) ? primary : detected;
}

/** Rejects after `ms` unless the promise settles first; aborts `controller` on timeout. */
function withTimeout<T>(promise: Promise<T>, ms: number, message: string, controller?: AbortController): Promise<T> {
	let timer: NodeJS.Timeout | undefined;
	const timeout = new Promise<never>((_, reject) => {
		timer = setTimeout(() => {
			controller?.abort();
			reject(new Error(message));
		}, ms);
	});
	return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/**
 * Transcription timeout for a file of `bytes`: 60 s plus 2 s per started MiB
 * (100 MB → about 4.3 min). Core's Deepgram call cannot be aborted, so a
 * timeout does not cancel the request; the budget must fit large files.
 */
export function transcribeTimeoutFor(bytes: number): number {
	const mib = Number.isFinite(bytes) && bytes > 0 ? Math.ceil(bytes / (1024 * 1024)) : 0;
	return TRANSCRIBE_TIMEOUT_MS + mib * TRANSCRIBE_MS_PER_MIB;
}

async function fileSize(file: string): Promise<number> {
	try {
		return (await fs.stat(file)).size;
	} catch {
		return 0;
	}
}

export function resolveTemplate(config: ResolvedConfig, name?: string): Template {
	if (!name) {
		return config.activeTemplate;
	}
	const found = config.templates.find((t) => t.name === name);
	if (!found) {
		throw new Error(`unknown template "${name}"; available: ${config.templates.map((t) => t.name).join(', ')}`);
	}
	return found;
}

/**
 * Tells the agent which glossary terms Deepgram did not get (VERBA-84), by
 * position: the terms themselves can be looked up with `verba_get_glossary`.
 */
function keytermWarning({ sent, total }: KeytermTruncation): string {
	return `Deepgram's keyterm limit: only the first ${sent} of ${total} glossary terms were sent for the transcription; `
		+ `the other ${total - sent} may be misspelled in rawTranscript. The order is that of "merged" in verba_get_glossary (same projectRoot): important terms first.`;
}

/**
 * Transcribes one audio file with Deepgram and cleans it up with the template.
 * A failed or timed-out cleanup is not fatal: the raw transcript comes back with
 * a warning, because the transcription has already been paid for.
 */
export async function transcribeAudio(req: TranscribeRequest, deps: TranscribeDeps): Promise<TranscribeResult> {
	const { config } = deps;
	if (config.provider === 'local') {
		throw new Error('transcription.provider is "local" (whisper.cpp), which verba-mcp does not support; verba-mcp only transcribes with Deepgram. No cloud fallback is used.');
	}
	if (config.provider !== 'deepgram') {
		throw new Error(`unknown transcription.provider ${JSON.stringify(config.provider)} ("deepgram" or "local"; is config.json readable?). Nothing was sent.`);
	}
	const language = req.language ?? config.transcriptionLanguage;
	if (!LANGUAGE.test(language)) {
		throw new Error(`invalid language "${language}" (use e.g. "de", "en-US" or "multi")`);
	}
	const template = req.cleanup === false ? undefined : resolveTemplate(config, req.template);
	// VERBA-15: `local` cleans through Ollama on this machine and never falls
	// back to Claude; an unknown value skips the cleanup (fail closed).
	const cleanupKind = cleanupProviderKind(config.cleanupProvider);
	const cleanupSkipped = !template ? undefined
		: !cleanupKind ? `cleanup.provider "${config.cleanupProvider}" is unknown (use "claude" or "local"); nothing was sent to Claude`
			: cleanupKind === 'local' && !deps.localCleanup ? 'cleanup.provider is "local", but this verba-mcp has no local cleanup; nothing was sent to Claude'
				: undefined;
	const needsClaude = !!template && !cleanupSkipped && cleanupKind === 'claude';

	let anthropicMissing = false;
	if (deps.prepareKeys) {
		const have = await deps.prepareKeys(needsClaude ? ['deepgram', 'anthropic'] : ['deepgram']);
		if (!have.has('deepgram')) {
			throw new Error(missingKeyMessage('deepgram'));
		}
		anthropicMissing = needsClaude && !have.has('anthropic');
	}

	deps.transcriber.setLanguage(language);
	let raw: string;
	let detectedLanguage: string | undefined;
	let languageContext: ReturnType<typeof cleanupLanguageContext>;
	const warnings: string[] = [];
	const timeoutMs = deps.transcribeTimeoutMs ?? transcribeTimeoutFor(await fileSize(req.file));
	try {
		const result = await withTimeout(
			deps.transcriber.transcribe(req.file, deps.glossary),
			timeoutMs,
			`transcription timed out after ${Math.round(timeoutMs / 1000)} s; the Deepgram request cannot be cancelled and may still complete and be billed, so do not retry the same file right away`,
		);
		raw = result.text;
		detectedLanguage = result.detectedLanguage;
		languageContext = cleanupLanguageContext(result);
		if (result.keytermTruncation) {
			warnings.push(keytermWarning(result.keytermTruncation));
		}
	} catch (err) {
		if (err instanceof NoSpeechError) {
			throw new Error('no speech detected in the audio file');
		}
		throw err;
	}

	if (!template) {
		return { text: raw, rawTranscript: raw, cleaned: false, detectedLanguage, warnings };
	}
	if (cleanupSkipped) {
		return {
			text: raw,
			rawTranscript: raw,
			cleaned: false,
			template: template.name,
			detectedLanguage,
			warnings: [...warnings, `cleanup skipped, returning the raw transcript: ${cleanupSkipped}`],
		};
	}
	if (anthropicMissing) {
		return {
			text: raw,
			rawTranscript: raw,
			cleaned: false,
			template: template.name,
			detectedLanguage,
			warnings: [...warnings, `cleanup skipped, returning the raw transcript: ${missingKeyMessage('anthropic')}`],
		};
	}

	const cleanup = cleanupKind === 'local' && deps.localCleanup ? deps.localCleanup : deps.cleanup;
	cleanup.setGlossary(deps.glossary);
	cleanup.setExpansions(config.expansions);
	const context = cleanupContextFor(config, languageContext, template);
	if (req.language) {
		// A fixed `language` in config.json stands for the user's own dictation
		// language and replaces the detected one in the cleanup prompt. A language
		// the agent names for this file is more specific.
		const hint = cleanupLanguage(req.language, languageContext.detectedLanguage);
		if (hint) {
			context.detectedLanguage = hint;
		} else {
			delete context.detectedLanguage;
		}
	}
	const controller = new AbortController();
	try {
		const cleaned = await withTimeout(
			cleanup.process(raw, context, controller.signal),
			deps.cleanupTimeoutMs ?? CLEANUP_TIMEOUT_MS,
			'cleanup timed out',
			controller,
		);
		return { text: cleaned, rawTranscript: raw, cleaned: true, template: template.name, detectedLanguage, warnings };
	} catch (err) {
		const detail = err instanceof Error ? err.message : String(err);
		return {
			text: raw,
			rawTranscript: raw,
			cleaned: false,
			template: template.name,
			detectedLanguage,
			warnings: [...warnings, `cleanup failed, returning the raw transcript: ${detail}`],
		};
	}
}
