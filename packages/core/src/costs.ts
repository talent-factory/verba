/**
 * API usage cost tracking shared by both hosts (VERBA-51): the price table,
 * the persisted {@link CostTracker}, and the pure aggregation/formatting
 * helpers the cost views (VS Code WebView panel, macOS `costs` window) use.
 *
 * Moved here unchanged from the VS Code extension (`src/costTracker.ts`,
 * `src/costOverviewPanel.ts`); the storage key `verba.costRecords` and the
 * record shape stay the same, so existing VS Code data keeps working.
 */

import type { KeyValueStore, Notifier } from './adapters';

/** Key under which the records are persisted in the host's {@link KeyValueStore}. */
export const COST_RECORDS_STORAGE_KEY = 'verba.costRecords';

/** Deepgram model billed per audio minute (must match the transcription providers). */
export const DEEPGRAM_COST_MODEL = 'nova-3';
/** Claude model billed per token (must match `CleanupService`'s model). */
export const CLAUDE_COST_MODEL = 'claude-haiku-4-5-20251001';
/** OpenAI embedding model (VS Code only). */
export const EMBEDDING_COST_MODEL = 'text-embedding-3-small';

/**
 * The single source of the prices both hosts use. These are list prices as of
 * {@link COST_PRICES.asOf}; actual bills can differ (rounding, minimums,
 * discounts, price changes), so every figure derived from them is an estimate.
 * Verify at https://deepgram.com/pricing and https://www.anthropic.com/pricing.
 */
export const COST_PRICES = {
	/** Month the prices below were last checked (YYYY-MM). */
	asOf: '2026-03',
	/** Deepgram Nova-3, pre-recorded: USD per audio minute. */
	deepgramPerMinute: 0.0043,
	/** Claude Haiku 4.5: USD per 1M input tokens. */
	claudeInputPerMillion: 1.0,
	/** Claude Haiku 4.5: USD per 1M output tokens. */
	claudeOutputPerMillion: 5.0,
	/** text-embedding-3-small: USD per 1M tokens. */
	embeddingPerMillion: 0.02,
} as const;

export interface UsageRecord {
	timestamp: number;
	model: string;
	provider: 'openai' | 'anthropic' | 'deepgram';
	inputTokens?: number;
	outputTokens?: number;
	audioDurationSec?: number;
	costUsd: number;
}

export interface CostTrackerOptions {
	/** Clock (ms since epoch). Injectable so tests can cross a month boundary. */
	now?: () => number;
}

/** Records older than this are pruned from storage on every persist. */
const RETENTION_MS = 6 * 30 * 24 * 60 * 60 * 1000;

/**
 * Whether `timestamp` falls into the same calendar month (local time) as `now`.
 * "Month" in both hosts' cost views means the current calendar month.
 */
export function isSameCalendarMonth(timestamp: number, now: number): boolean {
	const a = new Date(now);
	const b = new Date(timestamp);
	return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth();
}

function isUsageRecord(r: unknown): r is UsageRecord {
	const o = r as Partial<UsageRecord> | null | undefined;
	return typeof o?.costUsd === 'number'
		&& typeof o?.timestamp === 'number'
		&& typeof o?.model === 'string'
		&& (o?.provider === 'openai' || o?.provider === 'anthropic' || o?.provider === 'deepgram');
}

/**
 * Tracks API usage costs. Records of this session are kept in memory; all
 * records are persisted via the {@link KeyValueStore} for cross-session
 * (monthly) totals.
 *
 * The constructor reads the store synchronously, so a host whose store loads
 * asynchronously (macOS) must construct the tracker only after loading it —
 * otherwise the first persist would overwrite the stored records.
 */
export class CostTracker {
	private readonly _globalState: KeyValueStore;
	private readonly _notifier?: Notifier;
	private readonly _now: () => number;
	private _previousRecords: UsageRecord[];
	private _sessionRecords: UsageRecord[] = [];
	private _persistFailureWarned = false;

	constructor(globalState: KeyValueStore, notifier?: Notifier, options: CostTrackerOptions = {}) {
		this._globalState = globalState;
		this._notifier = notifier;
		this._now = options.now ?? Date.now;
		const raw = globalState.get<unknown[]>(COST_RECORDS_STORAGE_KEY, []);
		this._previousRecords = (Array.isArray(raw) ? raw : []).filter(isUsageRecord);
	}

	trackDeepgramUsage(audioDurationSec: number): void {
		const costUsd = (audioDurationSec / 60) * COST_PRICES.deepgramPerMinute;
		this._add({
			timestamp: this._now(),
			model: DEEPGRAM_COST_MODEL,
			provider: 'deepgram',
			audioDurationSec,
			costUsd,
		});
	}

	trackClaudeUsage(inputTokens: number, outputTokens: number): void {
		const costUsd =
			(inputTokens / 1_000_000) * COST_PRICES.claudeInputPerMillion +
			(outputTokens / 1_000_000) * COST_PRICES.claudeOutputPerMillion;
		this._add({
			timestamp: this._now(),
			model: CLAUDE_COST_MODEL,
			provider: 'anthropic',
			inputTokens,
			outputTokens,
			costUsd,
		});
	}

	trackEmbeddingUsage(promptTokens: number): void {
		const costUsd = (promptTokens / 1_000_000) * COST_PRICES.embeddingPerMillion;
		this._add({
			timestamp: this._now(),
			model: EMBEDDING_COST_MODEL,
			provider: 'openai',
			inputTokens: promptTokens,
			costUsd,
		});
	}

	getSessionCosts(): number {
		return sumCosts(this._sessionRecords);
	}

	getTotalCosts(): number {
		return sumCosts(this.getTotalRecords());
	}

	getSessionRecords(): UsageRecord[] {
		return [...this._sessionRecords];
	}

	/**
	 * Returns records from the current calendar month only.
	 * Records older than 6 months are pruned from storage during persist.
	 * Records between 1-6 months old are retained in storage but excluded
	 * from the returned array and from {@link getTotalCosts}.
	 */
	getTotalRecords(): UsageRecord[] {
		const now = this._now();
		return this._allRecords().filter(r => isSameCalendarMonth(r.timestamp, now));
	}

	/** Deletes every record (this session and all stored months). */
	resetTotalCosts(): void {
		this._previousRecords = [];
		this._sessionRecords = [];
		Promise.resolve(this._globalState.update(COST_RECORDS_STORAGE_KEY, []))
			.catch((err: unknown) => {
				console.error('[Verba] Failed to reset cost records:', err);
				this._notifier?.warn('Verba: Failed to reset cost records. Cost data may be stale.');
			});
	}

	private _add(record: UsageRecord): void {
		this._sessionRecords.push(record);
		this._persist();
	}

	private _allRecords(): UsageRecord[] {
		return [...this._previousRecords, ...this._sessionRecords];
	}

	private _persist(): void {
		// Prune records older than 6 months to prevent unbounded storage growth
		const cutoff = this._now() - RETENTION_MS;
		const records = this._allRecords().filter(r => r.timestamp > cutoff);
		Promise.resolve(this._globalState.update(COST_RECORDS_STORAGE_KEY, records))
			.then(() => {
				this._persistFailureWarned = false;
			})
			.catch((err: unknown) => {
				console.error('[Verba] Failed to persist cost records:', err);
				if (!this._persistFailureWarned) {
					this._persistFailureWarned = true;
					this._notifier?.warn('Verba: Failed to save cost records. Usage data for this session may be lost.');
				}
			});
	}
}

function sumCosts(records: UsageRecord[]): number {
	return records.reduce((sum, r) => sum + r.costUsd, 0);
}

// ─── Aggregation and formatting (pure; shared by the cost views) ────────────

export interface AggregatedModel {
	model: string;
	provider: 'openai' | 'anthropic' | 'deepgram';
	category: 'Transcription' | 'Embedding' | 'Processing' | 'Unknown';
	totalCostUsd: number;
	inputTokens?: number;
	outputTokens?: number;
	audioDurationSec?: number;
}

const MODEL_CATEGORY_MAP: Record<string, AggregatedModel['category']> = {
	[DEEPGRAM_COST_MODEL]: 'Transcription',
	[EMBEDDING_COST_MODEL]: 'Embedding',
	[CLAUDE_COST_MODEL]: 'Processing',
};

/**
 * Groups UsageRecords by model, summing costs, tokens, and audio duration.
 */
export function aggregateRecords(records: UsageRecord[]): AggregatedModel[] {
	const map = new Map<string, AggregatedModel>();

	for (const record of records) {
		let agg = map.get(record.model);
		if (!agg) {
			agg = {
				model: record.model,
				provider: record.provider,
				category: MODEL_CATEGORY_MAP[record.model] ?? 'Unknown',
				totalCostUsd: 0,
				inputTokens: undefined,
				outputTokens: undefined,
				audioDurationSec: undefined,
			};
			map.set(record.model, agg);
		}

		agg.totalCostUsd += record.costUsd;

		if (record.inputTokens !== undefined) {
			agg.inputTokens = (agg.inputTokens ?? 0) + record.inputTokens;
		}
		if (record.outputTokens !== undefined) {
			agg.outputTokens = (agg.outputTokens ?? 0) + record.outputTokens;
		}
		if (record.audioDurationSec !== undefined) {
			agg.audioDurationSec = (agg.audioDurationSec ?? 0) + record.audioDurationSec;
		}
	}

	return Array.from(map.values());
}

/** `$0.0123` — four decimals, since single dictations cost fractions of a cent. */
export function formatCost(cost: number): string {
	return `$${cost.toFixed(4)}`;
}

/** `12,345` (en-US grouping). */
export function formatTokens(count: number): string {
	return count.toLocaleString('en-US');
}

/** `1.5 min`. */
export function formatAudioDuration(seconds: number): string {
	const minutes = seconds / 60;
	return `${minutes.toFixed(1)} min`;
}

/** Display name of a provider. */
export function providerDisplayName(provider: AggregatedModel['provider']): string {
	return provider === 'deepgram' ? 'Deepgram' : provider === 'openai' ? 'OpenAI' : 'Anthropic';
}
