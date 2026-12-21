import type { ConfigProvider } from '@verba/core';

/**
 * Live preview of a continuous dictation (VERBA-71): while an utterance is
 * spoken, the HUD shows Deepgram's interim text (`continuous:preview` from
 * `streaming.rs`). Pure parts only; `ContinuousSession` decides when.
 */

/**
 * Characters that fit the HUD label: the pill is 300 px wide (`tauri.conf.json`)
 * and does not wrap; dot, icon, gaps and padding leave the label about 200 px,
 * which this many characters of the 13 px system font fit with room to spare.
 * The label cuts at the right, so a longer text would hide the newest words.
 */
export const PREVIEW_MAX_CHARS = 26;

/** As the cleanup progress (VERBA-66): each update re-shows the pill. */
export const PREVIEW_INTERVAL_MS = 250;

/**
 * The last words of `text` that fit into `maxChars`, behind a leading "…"
 * when something was cut. A single word longer than that keeps its end.
 * Whitespace is collapsed; an empty text stays empty.
 */
export function previewTail(text: string, maxChars = PREVIEW_MAX_CHARS): string {
	const words = text.trim().split(/\s+/).filter((w) => w.length > 0);
	const full = words.join(' ');
	if ([...full].length <= maxChars) { return full; }
	const room = Math.max(1, maxChars - 1); // the "…"
	let tail = '';
	for (let i = words.length - 1; i >= 0; i--) {
		const next = tail ? `${words[i]} ${tail}` : words[i];
		if ([...next].length > room) { break; }
		tail = next;
	}
	if (!tail) {
		tail = [...words[words.length - 1]].slice(-room).join('');
	}
	return `…${tail}`;
}

/**
 * Shows at most one value per interval: the first at once, later ones once the
 * interval is over — always the newest, so the words said last are never
 * dropped (unlike the cleanup counter, a stale text would stay on screen).
 * `cancel` drops a pending value: nothing is shown after it.
 */
export class PreviewThrottle<T> {
	private lastAt = -Infinity;
	private pending: { value: T } | null = null;
	private timer: ReturnType<typeof setTimeout> | null = null;

	constructor(
		private readonly show: (value: T) => void,
		private readonly intervalMs = PREVIEW_INTERVAL_MS,
	) {}

	push(value: T): void {
		const wait = this.lastAt + this.intervalMs - performance.now(); // monotonic: a clock change must not stall it
		if (wait <= 0 && this.timer === null) {
			this.fire(value);
			return;
		}
		this.pending = { value };
		if (this.timer === null) {
			this.timer = setTimeout(() => {
				this.timer = null;
				const p = this.pending;
				this.pending = null;
				if (p) { this.fire(p.value); }
			}, Math.max(0, wait));
		}
	}

	cancel(): void {
		if (this.timer !== null) { clearTimeout(this.timer); }
		this.timer = null;
		this.pending = null;
	}

	private fire(value: T): void {
		this.lastAt = performance.now();
		this.show(value);
	}
}

/**
 * `continuous.livePreview` (macOS only, like `history.*`; not in core's
 * schema): absent → on, a boolean → as written. Anything else — another
 * type, a `continuous` section that is no object, flat `"continuous.*"` keys,
 * an unreadable config file — is read as an attempted opt-out: off. The
 * preview puts spoken text on screen, so an unclear setting must not mean "on".
 */
export function resolveLivePreview(provider: ConfigProvider, raw: Record<string, unknown> | undefined, malformed = false): boolean {
	if (malformed) { return false; }
	const section = raw?.['continuous'];
	const badSection = section !== undefined && (section === null || typeof section !== 'object' || Array.isArray(section));
	if (badSection || (raw !== undefined && Object.keys(raw).some((k) => k.startsWith('continuous.')))) {
		console.warn('[Verba] config section `continuous` not readable (not an object, or flat "continuous.*" keys); live preview off');
		return false;
	}
	const value = provider.get<unknown>('continuous.livePreview', undefined);
	if (value === undefined) { return true; }
	if (typeof value === 'boolean') { return value; }
	console.warn('[Verba] `continuous.livePreview` is not true/false; live preview off');
	return false;
}
