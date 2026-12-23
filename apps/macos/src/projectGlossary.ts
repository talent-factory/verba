import { fallbackKeyterms, mergeGlossary, parseGlossaryFile, prioritizeGlossary, PROJECT_GLOSSARY_FILE, truncateKeyterms, type ResolvedConfig } from '@verba/core';
import type { InvokeFn } from './controller';

/**
 * Project glossary (VERBA-87): the `.verba-glossary.json` of the repo the user
 * dictates into, merged with the global glossary for one dictation (or one
 * continuous session). `project_glossary.rs` finds the repo and reads the file
 * (size limit, no symlink out of the repo, nothing under Secure Input); the
 * terms are validated by core (`isSafeGlossaryTerm`, VERBA-85).
 */

/**
 * Project terms used per dictation, highest priority first. The cleanup prompt
 * carries the whole glossary, so the file of a foreign repo must not be able
 * to inflate every request.
 */
export const MAX_PROJECT_TERMS = 500;
/**
 * Their total size in UTF-8 bytes, separators included: they share the local
 * cleanup model's context (`num_ctx` 8192 tokens) with the prompt, the global
 * terms and the transcript. Bytes, not characters: non-Latin scripts cost
 * about a token per character.
 */
export const MAX_PROJECT_BYTES = 8000;

const SEPARATOR_BYTES = 2;

/** The leading `terms` within both limits. */
function withinLimits(terms: string[]): string[] {
	const encoder = new TextEncoder();
	let bytes = 0;
	const end = terms.findIndex((term, i) => {
		bytes += encoder.encode(term).length + SEPARATOR_BYTES;
		return i >= MAX_PROJECT_TERMS || bytes > MAX_PROJECT_BYTES;
	});
	return end === -1 ? terms : terms.slice(0, end);
}

/**
 * A project file's content merged with the global entries, in core's order
 * (important first, then global before project). `null` = no usable project
 * term, so the global glossary applies unchanged.
 */
export function mergeProjectGlossary(content: string, globalEntries: ResolvedConfig['glossaryEntries']): string[] | null {
	const { entries, warning } = parseGlossaryFile(content);
	if (warning) { console.warn(`[Verba] project glossary ignored: ${warning}`); }
	if (!entries.length) {
		if (!warning) { console.warn('[Verba] project glossary: no usable terms, using the global glossary'); }
		return null;
	}
	const terms = prioritizeGlossary(entries);
	const kept = new Set(withinLimits(terms));
	if (terms.length > kept.size) {
		console.warn(`[Verba] project glossary: ${terms.length - kept.size} terms over the limit (${MAX_PROJECT_TERMS} terms, ${MAX_PROJECT_BYTES} bytes) ignored`);
	}
	const project = entries.filter((e) => kept.has(e.term));
	const merged = mergeGlossary(project, globalEntries);
	// Counts only: the terms may come from a private repo.
	console.log(`[Verba] project glossary: ${kept.size} terms from ${PROJECT_GLOSSARY_FILE}, ${merged.length} with the global ones`);
	return merged;
}

/** Reads and merges the active repo's glossary; rejects only if the IPC call does. */
export async function captureProjectGlossary(
	invoke: InvokeFn,
	config: Pick<ResolvedConfig, 'glossaryEntries' | 'editorApps' | 'terminalApps'>,
	targetPid?: number,
): Promise<string[] | null> {
	const content = await invoke<string | null>('project_glossary', { editorApps: config.editorApps, terminalApps: config.terminalApps, targetPid });
	return typeof content === 'string' ? mergeProjectGlossary(content, config.glossaryEntries) : null;
}

/** Keyterms of a continuous session: its merged glossary, or the global one for `null`. */
export function streamKeyterms(
	sessionGlossary: string[] | null,
	config: Pick<ResolvedConfig, 'glossary' | 'transcriptionLanguage'>,
): { keyterms: string[]; fallback: string[] | null } {
	const glossary = sessionGlossary ?? config.glossary;
	const keyterms = glossary.length ? truncateKeyterms(glossary, config.transcriptionLanguage) : [];
	return { keyterms, fallback: keyterms.length ? fallbackKeyterms(keyterms) : null };
}
