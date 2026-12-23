import { resolveOptIn } from './config/optIn';

/**
 * Context hints (VERBA-68): identifiers from the focused editor/terminal
 * window and, in a herdr agent pane, from the pane's repo, collected natively
 * (`context_hints.rs`) when a dictation starts and passed to the transcription
 * after the glossary — for this one recording only, never stored.
 */

/** Context terms per dictation; mirrors `MAX_TERMS` in `context_hints.rs`. */
export const MAX_CONTEXT_TERMS = 40;

/**
 * `transcription.contextHints` (macOS only, not in core's schema), read from
 * the parsed `config.json` object. Opt-in (VERBA-73): the hints are screen
 * content sent to Deepgram, so only `transcription: { contextHints: true }`
 * turns them on; absent → off. Everything else is off too, with a warning
 * when it looks like a mistyped setting: a non-boolean value (`"true"`, `1`),
 * the flat key `"transcription.contextHints"` (whatever its value) and a
 * `transcription` that is not an object.
 */
export function resolveContextHintsEnabled(config: Record<string, unknown>): boolean {
	return resolveOptIn(config, 'transcription', 'contextHints', 'context hints');
}

/**
 * The terms for one transcription: the glossary first and complete (core's
 * `truncateKeyterms` cuts from the end, so the user's own terms keep their
 * budget), then up to {@link MAX_CONTEXT_TERMS} context terms not already in
 * it (case-insensitive).
 */
export function mergeTerms(glossary: string[], hints: readonly string[]): string[] {
	if (!hints.length) { return glossary; }
	const seen = new Set(glossary.map((t) => t.trim().toLowerCase()));
	const extra: string[] = [];
	for (const raw of hints) {
		const term = raw.trim();
		const key = term.toLowerCase();
		if (!term || seen.has(key)) { continue; }
		seen.add(key);
		extra.push(term);
		if (extra.length >= MAX_CONTEXT_TERMS) { break; }
	}
	return [...glossary, ...extra];
}
