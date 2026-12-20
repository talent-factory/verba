import type { HistoryEntry, ReinsertOutcome } from './historyEntry';
import { t } from '../i18n';

/** Entries per page in the history window. */
export const PAGE_SIZE = 50;
/** Wait after the last keystroke before searching. */
export const SEARCH_DEBOUNCE_MS = 150;

const pad = (n: number): string => String(n).padStart(2, '0');

/**
 * Short time label for the list in the interface language (VERBA-50): "just
 * now", "N min ago", "HH:MM" (today), "yesterday HH:MM", otherwise "DD.MM.YYYY".
 */
export function formatTime(timestamp: number, now: number = Date.now()): string {
	const diffSec = Math.floor((now - timestamp) / 1000);
	if (diffSec < 60) { return t('history.justNow'); }
	if (diffSec < 3600) { return t('history.minutesAgo', { n: Math.floor(diffSec / 60) }); }
	const d = new Date(timestamp);
	const today = new Date(now);
	const hm = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
	const sameDay = (a: Date, b: Date): boolean =>
		a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
	if (sameDay(d, today)) { return hm; }
	const yesterday = new Date(now);
	yesterday.setDate(yesterday.getDate() - 1);
	if (sameDay(d, yesterday)) { return t('history.yesterday', { time: hm }); }
	return `${pad(d.getDate())}.${pad(d.getMonth() + 1)}.${d.getFullYear()}`;
}

/** First `max` characters on one line, with an ellipsis if cut. */
export function excerpt(text: string, max = 90): string {
	const oneLine = text.replace(/\s+/g, ' ').trim();
	return oneLine.length <= max ? oneLine : `${oneLine.slice(0, max - 1)}…`;
}

/** Secondary list line: app · template · delivery note. */
export function entryMeta(e: HistoryEntry): string {
	const parts = [e.targetAppName ?? e.targetBundleId ?? t('history.unknownApp')];
	parts.push(e.templateName ?? (e.cleanupStatus === 'cleaned' ? t('history.cleanup') : t('history.rawText')));
	if (e.delivery === 'failed') { parts.push(t('history.notInserted')); }
	if (e.delivery === 'shown') { parts.push(t('history.onlyShown')); }
	if (e.delivery === 'not-submitted') { parts.push(t('history.notSubmitted')); }
	if (e.hasAudio) { parts.push('🎙'); }
	return parts.join(' · ');
}

/** Whether the window was hidden by this re-insert (focus went back to the target). */
export function reinsertHidesWindow(outcome: ReinsertOutcome): boolean {
	return outcome === 'pasted' || outcome === 'secure-input' || outcome === 'paste-failed';
}

/**
 * Status line for the (still visible) window after a re-insert, `null` if
 * none. Outcomes that hid the window ({@link reinsertHidesWindow}) were
 * already reported by a native notification (`history_cmd.rs`).
 */
export function reinsertMessage(outcome: ReinsertOutcome): string | null {
	switch (outcome) {
		case 'pasted':
		case 'secure-input':
		case 'paste-failed': return null;
		case 'copied': return t('history.reinsertCopied');
		case 'needs-accessibility': return t('history.reinsertNeedsAccessibility');
		case 'focus-lost': return t('history.reinsertFocusLost');
	}
}

/**
 * Label of the insert button. Names the app ⌘Enter really pastes into (the
 * one in front when the window was opened), not the entry's original app.
 */
export function insertLabel(targetName: string | null): string {
	return targetName ? t('history.insertInto', { app: targetName }) : t('history.insert');
}

/**
 * Waits until the search in flight has settled, including any search that
 * started while waiting, so an action acts on the list for the current query.
 * `current` returns the promise of the latest search.
 */
export async function whenSettled(current: () => Promise<void>): Promise<void> {
	for (;;) {
		const p = current();
		await p;
		if (p === current()) { return; }
	}
}

/** Moves a list selection by `delta`, clamped; `-1` = nothing selected. */
export function moveSelection(current: number, delta: number, count: number): number {
	if (count === 0) { return -1; }
	if (current < 0) { return delta > 0 ? 0 : count - 1; }
	return Math.min(count - 1, Math.max(0, current + delta));
}

/**
 * Debounces `fn`; `flush` runs a pending call now. `schedule` is injectable
 * for tests (returns a canceller).
 */
export function debounce(
	fn: () => void,
	ms: number,
	schedule: (f: () => void, ms: number) => () => void = (f, t) => { const h = setTimeout(f, t); return () => clearTimeout(h); },
): { trigger(): void; flush(): void } {
	let cancel: (() => void) | null = null;
	const run = (): void => { cancel = null; fn(); };
	return {
		trigger(): void {
			cancel?.();
			cancel = schedule(run, ms);
		},
		flush(): void {
			if (cancel) { cancel(); run(); }
		},
	};
}

/**
 * Guards against out-of-order search results: only the reply to the latest
 * request may update the list.
 */
export class LatestOnly {
	private seq = 0;
	next(): number { return ++this.seq; }
	isLatest(n: number): boolean { return n === this.seq; }
}
