import * as fs from 'fs';
import { TranscriptionSettingsError } from './transcriptionService';
import { Expansion, glossaryCapacity, mergeGlossary, parseGlossaryEntries, parseGlossaryFile, toGlossaryTerm, type GlossaryCapacity, type GlossaryEntry, type GlossaryTerm } from '@verba/core';

/** Trusted hosts for model download redirects (Hugging Face CDN). */
export const TRUSTED_DOWNLOAD_HOSTS = [
	'huggingface.co',
	'cdn-lfs.huggingface.co',
	'cdn-lfs-us-1.huggingface.co',
	// Hugging Face's own CDN domain. The regional host changes (cdn-lfs.hf.co, later
	// us.aws.cdn.hf.co), so the domain is trusted. This says where a file
	// comes from, not which file it is.
	'hf.co',
];

/** Checks whether a URL points to a trusted download host (Hugging Face CDN). */
export function isTrustedDownloadHost(urlString: string): boolean {
	try {
		const { hostname } = new URL(urlString);
		return TRUSTED_DOWNLOAD_HOSTS.some(h => hostname === h || hostname.endsWith('.' + h));
	} catch (err) {
		console.warn('[Verba] Could not parse URL for trust check:', urlString, err);
		return false;
	}
}

/** Silently removes a file if it exists. Logs errors for non-ENOENT failures. */
export function cleanupFile(filePath: string): void {
	try {
		fs.unlinkSync(filePath);
	} catch (err: unknown) {
		if (err instanceof Error && (err as NodeJS.ErrnoException).code !== 'ENOENT') {
			console.error('[Verba] Failed to clean up temp file:', err);
		}
	}
}

/** Validates that a value is a well-formed Expansion with non-empty strings. */
export function isValidExpansion(e: unknown): e is Expansion {
	return typeof (e as any)?.abbreviation === 'string' && (e as any).abbreviation.trim() !== ''
		&& typeof (e as any)?.expansion === 'string' && (e as any).expansion.trim() !== '';
}

/**
 * Merges two expansion lists, with overrides taking precedence over base
 * for same abbreviation (case-insensitive).
 */
export function mergeExpansions(base: Expansion[], overrides: Expansion[]): Expansion[] {
	const merged = new Map<string, Expansion>();
	for (const e of [...base, ...overrides]) {
		const key = e.abbreviation.toLowerCase();
		merged.set(key, { abbreviation: key, expansion: e.expansion });
	}
	return [...merged.values()];
}

/**
 * The glossary the VS Code host uses: the terms of a `.verba-glossary.json`
 * (`content`, `undefined` when there is none) merged with the global
 * `verba.glossary` entries. Important terms come first, from either source
 * (VERBA-70); within the same priority global terms come before workspace
 * ones (VERBA-75). Never throws: unusable content adds a `warning` and only the global
 * terms are returned.
 */
export function resolveWorkspaceGlossary(
	content: string | undefined,
	globalEntries: readonly GlossaryTerm[],
): { terms: string[]; warning?: string } {
	const file: { entries: GlossaryTerm[]; warning?: string } = content === undefined ? { entries: [] } : parseGlossaryFile(content);
	return { terms: mergeGlossary(file.entries, globalEntries), warning: file.warning };
}

/**
 * Appends generated terms to the entries of an existing `.verba-glossary.json`.
 * The order is kept, because it decides which terms reach Deepgram when the
 * list is cut (VERBA-96). Existing entries are kept as written; when a
 * term occurs more than once, an entry that marks it important wins, so the
 * command never drops an important mark (VERBA-70). A generated term already
 * present (as a string or an object) is not added again. `added` counts the
 * generated terms that were not in the file before.
 */
export function mergeGeneratedTerms(
	existing: readonly GlossaryEntry[],
	generated: readonly string[],
): { entries: GlossaryEntry[]; added: number } {
	const byTerm = new Map<string, GlossaryEntry>();
	const keep = (entry: GlossaryEntry): void => {
		const t = toGlossaryTerm(entry);
		if (!t) { return; }
		const prev = byTerm.get(t.term);
		if (prev === undefined || (t.important && !toGlossaryTerm(prev)?.important)) {
			byTerm.set(t.term, entry);
		}
	};
	existing.forEach(keep);
	const before = byTerm.size;
	generated.forEach(keep);
	return { entries: [...byTerm.values()], added: byTerm.size - before };
}

/** Quick Pick items for generated terms: only as many as still fit are preselected (VERBA-96). */
export function glossaryPickItems(
	existing: readonly GlossaryEntry[],
	globalEntries: readonly GlossaryTerm[],
	candidates: readonly string[],
): { items: { label: string; picked: boolean }[]; capacity: GlossaryCapacity } {
	const capacity = glossaryCapacity(parseGlossaryEntries(existing), globalEntries, candidates);
	return { items: candidates.map((label, i) => ({ label, picked: i < capacity.free })), capacity };
}

/**
 * The project glossary after the user's selection. New terms follow in the
 * order of the ranking, not of the clicks. `overLimit` is set when it holds
 * more terms than it should; the command then asks before saving.
 */
export function applyGlossarySelection(
	existing: readonly GlossaryEntry[],
	globalEntries: readonly GlossaryTerm[],
	candidates: readonly string[],
	selected: readonly string[],
): { entries: GlossaryEntry[]; added: number; overLimit?: GlossaryCapacity } {
	const labels = new Set(selected);
	const merged = mergeGeneratedTerms(existing, candidates.filter(term => labels.has(term)));
	const capacity = glossaryCapacity(parseGlossaryEntries(merged.entries), globalEntries);
	return { ...merged, overLimit: capacity.existing > capacity.limit ? capacity : undefined };
}

/**
 * Parses and validates a JSON expansions file content.
 * Returns valid expansions, skip count, and an optional warning if the format was unexpected.
 */
export function parseExpansionsFile(content: string): { valid: Expansion[]; skipped: number; warning?: string } {
	const parsed = JSON.parse(content);
	if (!Array.isArray(parsed)) {
		return { valid: [], skipped: 0, warning: 'Expansions file must be a JSON array of {abbreviation, expansion} objects' };
	}
	const valid = parsed.filter(isValidExpansion);
	return { valid, skipped: parsed.length - valid.length };
}

export const WHISPER_MODELS: { name: string; file: string; size: string }[] = [
	{ name: 'tiny', file: 'ggml-tiny.bin', size: '~75 MB' },
	{ name: 'base', file: 'ggml-base.bin', size: '~148 MB' },
	{ name: 'small', file: 'ggml-small.bin', size: '~488 MB' },
	{ name: 'medium', file: 'ggml-medium.bin', size: '~1.5 GB' },
	{ name: 'large-v3-turbo', file: 'ggml-large-v3-turbo.bin', size: '~1.6 GB' },
];

export const WHISPER_MODEL_BASE_URL = 'https://huggingface.co/ggerganov/whisper.cpp/resolve/main';

/** Outcome of reading `verba.transcription.provider` and `verba.transcription.localModel`. */
export type TranscriptionSetup =
	| { kind: 'deepgram' }
	| { kind: 'local'; model: { name: string; file: string } }
	/** `provider` is what the user asked for, `'invalid'` when that is unknown. */
	| { kind: 'blocked'; provider: 'local' | 'invalid'; message: string };

/**
 * Validates the transcription settings. An invalid value blocks dictation and
 * never selects Deepgram: whoever chose (or tried to choose) offline
 * transcription must not have audio sent to the cloud (VERBA-93).
 * `localModel` only matters for the local provider.
 */
export function resolveTranscriptionSetup(provider: unknown, localModel: unknown): TranscriptionSetup {
	if (provider === 'deepgram') { return { kind: 'deepgram' }; }
	if (provider !== 'local') {
		return {
			kind: 'blocked',
			provider: 'invalid',
			message: `Unknown transcription provider "${provider}" in "verba.transcription.provider". Valid values: deepgram, local. Dictation is disabled until this is corrected.`,
		};
	}
	const model = WHISPER_MODELS.find(m => m.name === localModel);
	if (!model) {
		return {
			kind: 'blocked',
			provider: 'local',
			message: `Unknown model "${localModel}" in "verba.transcription.localModel". Valid models: ${WHISPER_MODELS.map(m => m.name).join(', ')}. Dictation is disabled until this is corrected.`,
		};
	}
	return { kind: 'local', model };
}

/**
 * Runs `transcribe`. If the transcription settings are invalid by then (they
 * changed during the recording), the finished recording is not lost: `askRetry`
 * shows the message and the user can retry after correcting the setting.
 * Resolves `undefined` when the user gives up. Other errors are passed on, unless
 * the recording was already kept: the corrected setting can still fail (model not
 * downloaded, no API key), so then every error asks again.
 * While `isBusy` (another dictation), a retry only asks again.
 */
export async function transcribeWithRetry<T>(
	transcribe: () => Promise<T>,
	askRetry: (message: string) => Promise<boolean>,
	isBusy: () => boolean,
): Promise<T | undefined> {
	let kept = false;
	for (;;) {
		try {
			return await transcribe();
		} catch (err: unknown) {
			if (!kept && !(err instanceof TranscriptionSettingsError)) { throw err; }
			kept = true;
			let message = err instanceof Error ? err.message : String(err);
			do {
				if (!await askRetry(message)) { return undefined; }
				message = 'Another dictation is running. Finish it first, then retry.';
			} while (isBusy());
		}
	}
}

/** Where `insertText` would put a text: the active document and terminal. */
export interface InsertTarget {
	document?: { readonly languageId: string };
	terminal?: object;
}

/** Whether `insertText` would write to the same place now as `before` (same priority rules). */
export function isSameInsertTarget(before: InsertTarget, now: InsertTarget, preferTerminal: boolean): boolean {
	const resolve = (t: InsertTarget) => (preferTerminal && t.terminal) || t.document || t.terminal;
	const target = resolve(now);
	return target !== undefined && target === resolve(before);
}
