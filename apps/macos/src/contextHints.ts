import type { ConfigProvider } from '@verba/core';

/**
 * Context hints (VERBA-68): identifiers from the focused editor/terminal
 * window and, in a herdr agent pane, from the pane's repo, collected natively
 * (`context_hints.rs`) when a dictation starts and passed to the transcription
 * after the glossary — for this one recording only, never stored.
 */

/** Context terms per dictation; mirrors `MAX_TERMS` in `context_hints.rs`. */
export const MAX_CONTEXT_TERMS = 40;

/**
 * `transcription.contextHints` (macOS only, not in core's schema): absent →
 * on; a boolean → as written. Anything else (`"false"`, `0`, …) is read as an
 * attempted opt-out: off, since the hints are screen content sent to Deepgram.
 */
export function resolveContextHintsEnabled(provider: ConfigProvider): boolean {
	const raw = provider.get<unknown>('transcription.contextHints', undefined);
	if (raw === undefined) { return true; }
	if (typeof raw !== 'boolean') {
		console.warn('[Verba] `transcription.contextHints` is not true/false; context hints off');
		return false;
	}
	return raw;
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
