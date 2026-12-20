import * as assert from 'assert';

import type { KeyValueStore } from '../../adapters';
import {
	aggregateRecords,
	COST_PRICES,
	COST_RECORDS_STORAGE_KEY,
	CostTracker,
	formatAudioDuration,
	formatCost,
	formatTokens,
	isSameCalendarMonth,
	providerDisplayName,
	type UsageRecord,
} from '../../costs';

/** In-memory store; `failNext` makes the next update reject. */
function memoryStore(initial: Record<string, unknown> = {}): KeyValueStore & { data: Record<string, unknown>; updates: number; failNext: boolean } {
	const store = {
		data: { ...initial },
		updates: 0,
		failNext: false,
		get<T>(key: string, defaultValue: T): T {
			return key in store.data ? (store.data[key] as T) : defaultValue;
		},
		update(key: string, value: unknown): Thenable<void> {
			store.updates++;
			if (store.failNext) {
				store.failNext = false;
				return Promise.reject(new Error('disk full'));
			}
			store.data[key] = value;
			return Promise.resolve();
		},
	};
	return store;
}

const flush = (): Promise<void> => new Promise(resolve => setImmediate(resolve));

/** Local-time ms for a date, so month boundaries are independent of the test machine's zone. */
const at = (y: number, m: number, d: number, h = 12): number => new Date(y, m - 1, d, h).getTime();

function record(timestamp: number, costUsd: number, extra: Partial<UsageRecord> = {}): UsageRecord {
	return { timestamp, model: 'nova-3', provider: 'deepgram', costUsd, ...extra };
}

suite('costs: prices', () => {
	test('carry the date they were checked', () => {
		assert.match(COST_PRICES.asOf, /^\d{4}-\d{2}$/);
	});

	test('Deepgram is billed per audio minute', () => {
		const tracker = new CostTracker(memoryStore());
		tracker.trackDeepgramUsage(90);
		assert.strictEqual(tracker.getSessionCosts(), 1.5 * COST_PRICES.deepgramPerMinute);
	});

	test('Claude is billed per input and output token', () => {
		const tracker = new CostTracker(memoryStore());
		tracker.trackClaudeUsage(1_000_000, 200_000);
		assert.strictEqual(tracker.getSessionCosts(), COST_PRICES.claudeInputPerMillion + 0.2 * COST_PRICES.claudeOutputPerMillion);
	});
});

suite('costs: CostTracker', () => {
	test('persists under the shared storage key and reloads in a new session', async () => {
		const store = memoryStore();
		const first = new CostTracker(store);
		first.trackDeepgramUsage(60);
		first.trackClaudeUsage(100, 50);
		await flush();
		assert.strictEqual((store.data[COST_RECORDS_STORAGE_KEY] as UsageRecord[]).length, 2);

		const second = new CostTracker(store);
		assert.strictEqual(second.getSessionCosts(), 0, 'a new session starts at zero');
		assert.strictEqual(second.getTotalRecords().length, 2, 'the month keeps the earlier session');
	});

	test('drops malformed stored records', () => {
		const store = memoryStore({ [COST_RECORDS_STORAGE_KEY]: [record(Date.now(), 1), { foo: 1 }, null, record(Date.now(), 'x' as unknown as number)] });
		assert.strictEqual(new CostTracker(store).getTotalRecords().length, 1);
	});

	test('a non-array stored value counts as no records', () => {
		const store = memoryStore({ [COST_RECORDS_STORAGE_KEY]: { not: 'an array' } });
		assert.deepStrictEqual(new CostTracker(store).getTotalRecords(), []);
	});

	test('the month total counts the current calendar month only (local time)', () => {
		let now = at(2026, 3, 31, 23);
		const store = memoryStore({
			[COST_RECORDS_STORAGE_KEY]: [record(at(2026, 2, 28), 5), record(at(2026, 3, 1, 0), 1)],
		});
		const tracker = new CostTracker(store, undefined, { now: () => now });
		tracker.trackDeepgramUsage(60);
		assert.strictEqual(tracker.getTotalRecords().length, 2, 'March: the 1st 00:00 and today');

		// Midnight passes into April: the March records leave the month total,
		// the session still counts them.
		now = at(2026, 4, 1, 0);
		assert.strictEqual(tracker.getTotalCosts(), 0);
		assert.strictEqual(tracker.getSessionRecords().length, 1);
		tracker.trackDeepgramUsage(60);
		assert.strictEqual(tracker.getTotalRecords().length, 1);
	});

	test('records older than six months are pruned on persist, younger ones kept', async () => {
		const now = at(2026, 12, 20);
		const old = record(now - 200 * 24 * 3600 * 1000, 1);
		const kept = record(now - 100 * 24 * 3600 * 1000, 2);
		const store = memoryStore({ [COST_RECORDS_STORAGE_KEY]: [old, kept] });
		const tracker = new CostTracker(store, undefined, { now: () => now });
		tracker.trackClaudeUsage(10, 10);
		await flush();
		const persisted = store.data[COST_RECORDS_STORAGE_KEY] as UsageRecord[];
		assert.deepStrictEqual(persisted.map(r => r.costUsd).slice(0, 1), [2]);
		assert.strictEqual(persisted.length, 2);
	});

	test('reset deletes the session and every stored month', async () => {
		const store = memoryStore({ [COST_RECORDS_STORAGE_KEY]: [record(Date.now(), 3)] });
		const tracker = new CostTracker(store);
		tracker.trackDeepgramUsage(60);
		tracker.resetTotalCosts();
		await flush();
		assert.strictEqual(tracker.getSessionCosts(), 0);
		assert.strictEqual(tracker.getTotalCosts(), 0);
		assert.deepStrictEqual(store.data[COST_RECORDS_STORAGE_KEY], []);
	});

	test('a failed persist warns once until a persist succeeds again', async () => {
		const warnings: string[] = [];
		const notifier = { info() {}, warn: (m: string) => warnings.push(m), error() {} };
		const store = memoryStore();
		const tracker = new CostTracker(store, notifier);
		store.failNext = true;
		tracker.trackDeepgramUsage(1);
		await flush();
		store.failNext = true;
		tracker.trackDeepgramUsage(1);
		await flush();
		assert.strictEqual(warnings.length, 1);
		tracker.trackDeepgramUsage(1);
		await flush();
		store.failNext = true;
		tracker.trackDeepgramUsage(1);
		await flush();
		assert.strictEqual(warnings.length, 2, 'warns again after a success');
	});
});

suite('costs: isSameCalendarMonth', () => {
	test('compares year and month in local time', () => {
		assert.ok(isSameCalendarMonth(at(2026, 12, 1, 0), at(2026, 12, 31, 23)));
		assert.ok(!isSameCalendarMonth(at(2026, 11, 30, 23), at(2026, 12, 1, 0)));
		assert.ok(!isSameCalendarMonth(at(2025, 12, 15), at(2026, 12, 15)), 'same month, other year');
	});
});

suite('costs: aggregation and formatting', () => {
	test('groups by model and sums cost, tokens and audio', () => {
		const models = aggregateRecords([
			record(1, 0.1, { audioDurationSec: 30 }),
			record(2, 0.2, { audioDurationSec: 90 }),
			{ timestamp: 3, model: 'claude-haiku-4-5-20251001', provider: 'anthropic', inputTokens: 10, outputTokens: 5, costUsd: 0.01 },
			{ timestamp: 4, model: 'claude-haiku-4-5-20251001', provider: 'anthropic', inputTokens: 20, outputTokens: 7, costUsd: 0.02 },
		]);
		assert.strictEqual(models.length, 2);
		const dg = models.find(m => m.model === 'nova-3')!;
		assert.strictEqual(dg.category, 'Transcription');
		assert.strictEqual(dg.audioDurationSec, 120);
		assert.ok(Math.abs(dg.totalCostUsd - 0.3) < 1e-12);
		const claude = models.find(m => m.provider === 'anthropic')!;
		assert.strictEqual(claude.category, 'Processing');
		assert.strictEqual(claude.inputTokens, 30);
		assert.strictEqual(claude.outputTokens, 12);
	});

	test('formats cost, tokens, audio and provider names', () => {
		assert.strictEqual(formatCost(0.01234), '$0.0123');
		assert.strictEqual(formatTokens(12345), '12,345');
		assert.strictEqual(formatAudioDuration(90), '1.5 min');
		assert.strictEqual(providerDisplayName('deepgram'), 'Deepgram');
		assert.strictEqual(providerDisplayName('anthropic'), 'Anthropic');
		assert.strictEqual(providerDisplayName('openai'), 'OpenAI');
	});
});
