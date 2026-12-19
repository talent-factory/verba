import {
	cleanupContextFor,
	CleanupService,
	NoSpeechError,
	type ResolvedConfig,
	type Template,
	type TranscriptionBackend,
} from '@verba/core';

import { missingKeyMessage } from './secrets';

export const TRANSCRIBE_TIMEOUT_MS = 60_000;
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
	transcribeTimeoutMs?: number;
	cleanupTimeoutMs?: number;
}

/** Accepts `multi`, `auto` and ISO-639-like codes (`de`, `en-US`). */
const LANGUAGE = /^(multi|auto|[a-z]{2,3}(-[A-Za-z0-9]{2,8})?)$/;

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
 * Transcribes one audio file with Deepgram and cleans it up with the template.
 * A failed or timed-out cleanup is not fatal: the raw transcript comes back with
 * a warning, because the transcription has already been paid for.
 */
export async function transcribeAudio(req: TranscribeRequest, deps: TranscribeDeps): Promise<TranscribeResult> {
	const { config } = deps;
	if (config.provider === 'local') {
		throw new Error('transcription.provider is "local" (whisper.cpp), which verba-mcp does not support; verba-mcp only transcribes with Deepgram. No cloud fallback is used.');
	}
	const language = req.language ?? config.transcriptionLanguage;
	if (!LANGUAGE.test(language)) {
		throw new Error(`invalid language "${language}" (use e.g. "de", "en-US" or "multi")`);
	}
	const template = req.cleanup === false ? undefined : resolveTemplate(config, req.template);

	deps.transcriber.setLanguage(language);
	let raw: string;
	let detectedLanguage: string | undefined;
	try {
		const result = await withTimeout(
			deps.transcriber.transcribe(req.file, deps.glossary),
			deps.transcribeTimeoutMs ?? TRANSCRIBE_TIMEOUT_MS,
			'transcription timed out',
		);
		raw = result.text;
		detectedLanguage = result.detectedLanguage;
	} catch (err) {
		if (err instanceof NoSpeechError) {
			throw new Error('no speech detected in the audio file');
		}
		throw err;
	}

	if (!template) {
		return { text: raw, rawTranscript: raw, cleaned: false, detectedLanguage, warnings: [] };
	}

	deps.cleanup.setGlossary(deps.glossary);
	deps.cleanup.setExpansions(config.expansions);
	const context = cleanupContextFor(config, detectedLanguage ? { detectedLanguage } : undefined, template);
	const controller = new AbortController();
	try {
		const cleaned = await withTimeout(
			deps.cleanup.process(raw, context, controller.signal),
			deps.cleanupTimeoutMs ?? CLEANUP_TIMEOUT_MS,
			'cleanup timed out',
			controller,
		);
		return { text: cleaned, rawTranscript: raw, cleaned: true, template: template.name, detectedLanguage, warnings: [] };
	} catch (err) {
		const detail = err instanceof Error ? err.message : String(err);
		return {
			text: raw,
			rawTranscript: raw,
			cleaned: false,
			template: template.name,
			detectedLanguage,
			warnings: [`cleanup failed, returning the raw transcript: ${detail}`],
		};
	}
}
