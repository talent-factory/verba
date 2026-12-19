import type { ConfigProvider } from '@verba/core';

/**
 * macOS-only history settings (VERBA-13), read from top-level `history.*` keys
 * in `~/.config/verba/config.json`. Deliberately not part of core's
 * `resolveConfig`: in VS Code a core key `history.*` would read as
 * `verba.history.*`, and `verba.history.maxEntries` already exists there with
 * its own meaning (500 entries, `package.json`).
 */
export interface HistoryConfig {
	/** Write new dictations to the history (existing entries are kept either way). */
	enabled: boolean;
	/** Delete entries older than this many days; 0 = keep forever. */
	retentionDays: number;
	/** Keep at most this many entries; oldest go first. 0 = no limit. */
	maxEntries: number;
	/** Also keep each recording's audio. Opt-in (privacy). */
	saveAudio: boolean;
	/**
	 * Whether retention may delete anything. `false` when the config file was
	 * malformed or a retention key held an invalid value: the defaults then
	 * stand in for a value the user did set (e.g. `retentionDays: 0` = keep
	 * forever), and pruning with them would delete history irrecoverably.
	 */
	pruneAllowed: boolean;
}

export const DEFAULT_HISTORY_CONFIG: HistoryConfig = {
	enabled: true,
	retentionDays: 90,
	maxEntries: 5000,
	saveAudio: false,
	pruneAllowed: true,
};

/** Same bounds as the VS Code `verba.history.maxEntries` setting. */
const MIN_ENTRIES = 10;
const MAX_ENTRIES = 100_000;
const MAX_RETENTION_DAYS = 36_500;

function bool(v: unknown, def: boolean): boolean {
	return typeof v === 'boolean' ? v : def;
}

function int(v: unknown, def: number, min: number, max: number): number {
	if (typeof v !== 'number' || !Number.isFinite(v)) { return def; }
	return Math.min(max, Math.max(min, Math.floor(v)));
}

/** Absent, or a usable number: anything else means the user's intent is unknown. */
function validRetentionValue(v: unknown): boolean {
	return v === undefined || (typeof v === 'number' && Number.isFinite(v));
}

/**
 * `maxEntries`: 0 = no limit (like `retentionDays: 0`), else at least
 * {@link MIN_ENTRIES}. Values between (1–9, negative) are not clamped up, they
 * are invalid: clamping 0 or 5 to 10 would delete all but 10 entries.
 */
function validMaxEntries(v: unknown): boolean {
	if (v === undefined) { return true; }
	if (typeof v !== 'number' || !Number.isFinite(v)) { return false; }
	const n = Math.floor(v);
	// Above the maximum is invalid too: lowering it would delete entries.
	return n === 0 || (n >= MIN_ENTRIES && n <= MAX_ENTRIES);
}

function maxEntriesOf(v: unknown, def: number): number {
	if (typeof v === 'number' && Number.isFinite(v) && Math.floor(v) === 0) { return 0; }
	return int(v, def, MIN_ENTRIES, MAX_ENTRIES);
}

/**
 * `history.enabled`: absent → on; a boolean → as written. Anything else
 * (`"false"`, `0`, …) is read as an attempted opt-out: off. History records
 * private text, so an unclear setting must never mean "on".
 */
function enabledOf(v: unknown, def: boolean): boolean {
	if (v === undefined) { return def; }
	return typeof v === 'boolean' ? v : false;
}

/**
 * Whether the `history` section is written in a form this resolver cannot
 * read: `history` present but not an object, or flat keys like
 * `"history.enabled"` (VS Code settings style, which the macOS schema does
 * not use). Then the user's intent is unknown: off, and no pruning.
 */
function unreadableSection(raw: Record<string, unknown> | undefined): boolean {
	if (!raw) { return false; }
	const section = raw['history'];
	const badSection = section !== undefined && (section === null || typeof section !== 'object' || Array.isArray(section));
	return badSection || Object.keys(raw).some((k) => k.startsWith('history.'));
}

/**
 * Resolves `history.*` with per-key fallback to the defaults (never throws).
 * `raw` is the parsed config object, used to spot a `history` section the
 * provider cannot see (see {@link unreadableSection}).
 */
export function resolveHistoryConfig(provider: ConfigProvider, raw?: Record<string, unknown>): HistoryConfig {
	const d = DEFAULT_HISTORY_CONFIG;
	const unreadable = unreadableSection(raw);
	if (unreadable) {
		console.warn('[Verba] history: config section `history` not readable (not an object, or flat "history.*" keys); history off, no pruning');
	}
	const enabledRaw = provider.get<unknown>('history.enabled', undefined);
	if (enabledRaw !== undefined && typeof enabledRaw !== 'boolean') {
		console.warn('[Verba] history: `history.enabled` is not true/false; treating it as off');
	}
	const pruneAllowed = !unreadable
		&& validRetentionValue(provider.get<unknown>('history.retentionDays', undefined))
		&& validMaxEntries(provider.get<unknown>('history.maxEntries', undefined));
	return {
		pruneAllowed,
		enabled: !unreadable && enabledOf(enabledRaw, d.enabled),
		retentionDays: int(provider.get<unknown>('history.retentionDays', d.retentionDays), d.retentionDays, 0, MAX_RETENTION_DAYS),
		maxEntries: maxEntriesOf(provider.get<unknown>('history.maxEntries', d.maxEntries), d.maxEntries),
		saveAudio: bool(provider.get<unknown>('history.saveAudio', d.saveAudio), d.saveAudio),
	};
}
