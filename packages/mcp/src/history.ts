import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

/**
 * Read-only access to the macOS app's dictation history (VERBA-13).
 *
 * Contract: `docs/macos/history-schema.md` — read the view `history_v1` (never
 * the tables), check `PRAGMA user_version`, keep read transactions short. Each
 * query runs in its own short-lived `/usr/bin/sqlite3 -readonly -safe` process,
 * so no read transaction outlives the call.
 */

/** One history entry (camelCase mapping of `history_v1`). */
export interface HistoryEntry {
	id: number;
	/** `created_at`, ms since the Unix epoch. */
	createdAt: number;
	rawTranscript: string;
	cleanedText: string;
	templateName: string | null;
	targetBundleId: string | null;
	targetAppName: string | null;
	/** `pasted` | `herdr` | `not-submitted` | `shown` | `failed` */
	delivery: string;
}

export interface HistoryPage {
	entries: HistoryEntry[];
	/** Set when the result is empty for a reason the caller should know. */
	notice?: string;
}

export interface HistoryReader {
	list(limit: number, offset: number): Promise<HistoryPage>;
	search(query: string, limit: number, offset: number): Promise<HistoryPage>;
}

/** Highest `user_version` whose `history_v1` this reader knows. */
export const SUPPORTED_SCHEMA_VERSION = 1;
/** FTS5's trigram tokenizer matches nothing for shorter queries (as in `history.rs`). */
const MIN_FTS_CHARS = 3;
const MAX_LIMIT = 100;
const MAX_QUERY_CHARS = 500;

/** `~/Library/Application Support/ch.talent-factory.verba/history.sqlite` (Tauri `app_data_dir`). */
export function defaultHistoryDbPath(home: string = os.homedir()): string {
	return path.join(home, 'Library', 'Application Support', 'ch.talent-factory.verba', 'history.sqlite');
}

/** Runs the sqlite3 CLI with the given arguments; resolves stdout. */
export type SqliteExec = (args: readonly string[]) => Promise<string>;

export function sqliteCliExec(binary = '/usr/bin/sqlite3', timeoutMs = 5_000): SqliteExec {
	return (args) =>
		new Promise((resolve, reject) => {
			execFile(binary, [...args], { timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024 }, (err, stdout, stderr) => {
				if (err) {
					reject(new Error(String(stderr || err.message).trim()));
				} else {
					resolve(stdout);
				}
			});
		});
}

/**
 * Removes control characters (incl. `\n`, `\r`, `\0`), trims and caps a user
 * query. With no line break left, nothing in it can start a new CLI line.
 */
export function sanitizeQuery(query: string): string {
	// eslint-disable-next-line no-control-regex
	return query.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, MAX_QUERY_CHARS);
}

/** SQL string literal: `'` doubled. */
export function sqlLiteral(value: string): string {
	return `'${value.replace(/'/g, "''")}'`;
}

/** One FTS5 phrase: `"` doubled, so operators (`AND`, `*`, `NEAR`, `:`) stay literal. */
export function ftsPhrase(value: string): string {
	return `"${value.replace(/"/g, '""')}"`;
}

function clampInt(v: number, min: number, max: number): number {
	const n = Number.isFinite(v) ? Math.trunc(v) : min;
	return Math.min(max, Math.max(min, n));
}

const COLUMNS = 'h.id, h.created_at, h.raw_transcript, h.cleaned_text, h.template_name, h.target_bundle_id, h.target_app_name, h.delivery';
const ORDER = 'ORDER BY h.created_at DESC, h.id DESC';

/** True when `query` would use the FTS5 index (not the substring scan). */
export function usesFts(query: string): boolean {
	return [...sanitizeQuery(query)].length >= MIN_FTS_CHARS;
}

/**
 * Errors of an `/usr/bin/sqlite3` that cannot read the app's FTS5 index: the
 * app's bundled SQLite enables FTS5 `secure-delete`, which bumps the index
 * format past what sqlite3 < 3.42 (macOS 13 ships 3.39) understands.
 */
const FTS_UNREADABLE = /fts5|file format|no such module|malformed/i;

/**
 * Builds the SELECT for a list or search; numbers are clamped, text is quoted.
 * `scan` forces the substring scan even for FTS-length queries.
 */
export function buildHistorySql(query: string, limit: number, offset: number, scan = false): string {
	const page = `LIMIT ${clampInt(limit, 1, MAX_LIMIT)} OFFSET ${clampInt(offset, 0, Number.MAX_SAFE_INTEGER)}`;
	const q = sanitizeQuery(query);
	if (!q) {
		return `SELECT ${COLUMNS} FROM history_v1 h ${ORDER} ${page};`;
	}
	if (!scan && [...q].length >= MIN_FTS_CHARS) {
		return `SELECT ${COLUMNS} FROM history_v1 h JOIN entries_fts f ON f.rowid = h.id WHERE entries_fts MATCH ${sqlLiteral(ftsPhrase(q))} ${ORDER} ${page};`;
	}
	const lit = sqlLiteral(q);
	return `SELECT ${COLUMNS} FROM history_v1 h WHERE instr(lower(h.raw_transcript), lower(${lit})) > 0 OR instr(lower(h.cleaned_text), lower(${lit})) > 0 ${ORDER} ${page};`;
}

function parseJsonRows(stdout: string): Record<string, unknown>[] {
	const text = stdout.trim();
	if (!text) {
		return []; // sqlite3 -json prints nothing for zero rows
	}
	const parsed: unknown = JSON.parse(text);
	return Array.isArray(parsed) ? (parsed as Record<string, unknown>[]) : [];
}

const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const strOrNull = (v: unknown): string | null => (typeof v === 'string' ? v : null);

function toEntry(row: Record<string, unknown>): HistoryEntry {
	return {
		id: Number(row.id),
		createdAt: Number(row.created_at),
		rawTranscript: str(row.raw_transcript),
		cleanedText: str(row.cleaned_text),
		templateName: strOrNull(row.template_name),
		targetBundleId: strOrNull(row.target_bundle_id),
		targetAppName: strOrNull(row.target_app_name),
		delivery: str(row.delivery),
	};
}

/** S1: reads `history_v1` through the sqlite3 CLI, read-only and in safe mode. */
export class SqliteCliHistoryReader implements HistoryReader {
	constructor(
		private readonly dbPath: string = defaultHistoryDbPath(),
		private readonly exec: SqliteExec = sqliteCliExec(),
	) {}

	list(limit: number, offset: number): Promise<HistoryPage> {
		return this.run('', limit, offset);
	}

	search(query: string, limit: number, offset: number): Promise<HistoryPage> {
		return this.run(query, limit, offset);
	}

	private args(sql: string): string[] {
		// -safe blocks .shell/.system/.output/ATTACH/load_extension at CLI level;
		// the SQL is one argv entry (no shell) and starts with SELECT/PRAGMA.
		return ['-readonly', '-safe', '-bail', '-json', '-cmd', '.timeout 2000', this.dbPath, sql];
	}

	private async run(query: string, limit: number, offset: number): Promise<HistoryPage> {
		try {
			await fs.access(this.dbPath);
		} catch {
			return { entries: [], notice: 'No dictation history found (the Verba macOS app has not stored any yet, or it was cleared).' };
		}
		const versionRows = parseJsonRows(await this.exec(this.args('PRAGMA user_version;')));
		const version = Number(versionRows[0]?.user_version ?? 0);
		if (version === 0) {
			return { entries: [], notice: 'The history database is not initialised yet.' };
		}
		try {
			const rows = parseJsonRows(await this.exec(this.args(buildHistorySql(query, limit, offset))));
			return { entries: rows.map(toEntry) };
		} catch (err) {
			if (version > SUPPORTED_SCHEMA_VERSION) {
				throw new Error(`The history schema (version ${version}) is newer than verba-mcp supports (${SUPPORTED_SCHEMA_VERSION}); update verba-mcp.`);
			}
			const message = err instanceof Error ? err.message : String(err);
			if (!usesFts(query) || !FTS_UNREADABLE.test(message)) {
				throw err;
			}
			// The system sqlite3 cannot read the app's FTS5 index: same results
			// (case-insensitive substring), just without the index.
			const rows = parseJsonRows(await this.exec(this.args(buildHistorySql(query, limit, offset, true))));
			return {
				entries: rows.map(toEntry),
				notice: 'Searched without the full-text index (this macOS sqlite3 cannot read it); matching is the same case-insensitive substring search, just slower.',
			};
		}
	}
}
