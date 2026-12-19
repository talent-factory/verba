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
	/** Keep at most this many entries; oldest go first. */
	maxEntries: number;
	/** Also keep each recording's audio. Opt-in (privacy). */
	saveAudio: boolean;
}

export const DEFAULT_HISTORY_CONFIG: HistoryConfig = {
	enabled: true,
	retentionDays: 90,
	maxEntries: 5000,
	saveAudio: false,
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

/** Resolves `history.*` with per-key fallback to the defaults (never throws). */
export function resolveHistoryConfig(provider: ConfigProvider): HistoryConfig {
	const d = DEFAULT_HISTORY_CONFIG;
	return {
		enabled: bool(provider.get<unknown>('history.enabled', d.enabled), d.enabled),
		retentionDays: int(provider.get<unknown>('history.retentionDays', d.retentionDays), d.retentionDays, 0, MAX_RETENTION_DAYS),
		maxEntries: int(provider.get<unknown>('history.maxEntries', d.maxEntries), d.maxEntries, MIN_ENTRIES, MAX_ENTRIES),
		saveAudio: bool(provider.get<unknown>('history.saveAudio', d.saveAudio), d.saveAudio),
	};
}
