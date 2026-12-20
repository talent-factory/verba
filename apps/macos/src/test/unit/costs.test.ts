import * as assert from 'assert';

import { COST_PRICES, COST_RECORDS_STORAGE_KEY, type KeyValueStore, type UsageRecord } from '@verba/core';

import { buildCostSnapshot, groupByProvider, isCostSnapshot, trayLine, usageLines } from '../../costs/costModel';
import { MacCostTracking } from '../../costs/costTracking';

const at = (y: number, m: number, d: number, h = 12): number => new Date(y, m - 1, d, h).getTime();
const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

/** A store that, like `TauriKeyValueStore`, serves `get` from a cache filled by `init`. */
class LazyStore implements KeyValueStore {
	cache: Record<string, unknown> = {};
	constructor(private readonly disk: Record<string, unknown>) {}
	async init(): Promise<void> { this.cache = { ...this.disk }; }
	get<T>(key: string, defaultValue: T): T { return key in this.cache ? (this.cache[key] as T) : defaultValue; }
	update(key: string, value: unknown): Thenable<void> {
		this.cache[key] = value;
		this.disk[key] = value;
		return Promise.resolve();
	}
}

function fakeInvoke() {
	const calls: { cmd: string; args?: Record<string, unknown> }[] = [];
	const invoke = async <T>(cmd: string, args?: Record<string, unknown>): Promise<T> => {
		calls.push({ cmd, args });
		return undefined as T;
	};
	return { calls, invoke, published: () => calls.filter((c) => c.cmd === 'costs_publish') };
}

const dg = (timestamp: number, costUsd: number): UsageRecord => ({ timestamp, model: 'nova-3', provider: 'deepgram', audioDurationSec: 60, costUsd });

suite('costs (macOS): model', () => {
	test('the snapshot splits session and month, with the tray line and price date', () => {
		const now = at(2026, 12, 20);
		const snapshot = buildCostSnapshot({
			getSessionRecords: () => [dg(now, 0.01)],
			getTotalRecords: () => [dg(at(2026, 12, 1), 0.5), dg(now, 0.01)],
		}, now);
		assert.strictEqual(snapshot.session.totalUsd, 0.01);
		assert.strictEqual(snapshot.month.totalUsd, 0.51);
		assert.strictEqual(snapshot.month.models[0].audioDurationSec, 120);
		assert.strictEqual(snapshot.trayLine, 'Kosten: Session $0.0100 · Monat $0.5100');
		assert.strictEqual(snapshot.pricesAsOf, COST_PRICES.asOf);
		assert.match(snapshot.monthLabel, /2026/);
		assert.ok(isCostSnapshot(JSON.parse(JSON.stringify(snapshot))), 'survives the IPC round trip');
	});

	test('rejects malformed snapshots from the IPC boundary', () => {
		assert.ok(!isCostSnapshot(null));
		assert.ok(!isCostSnapshot({ session: { models: [], totalUsd: 0 } }));
	});

	test('formats the tray line with four decimals', () => {
		assert.strictEqual(trayLine(0, 1.23456), 'Kosten: Session $0.0000 · Monat $1.2346');
	});

	test('card lines: audio minutes for Deepgram, tokens in/out for Claude', () => {
		assert.deepStrictEqual(usageLines({ model: 'nova-3', provider: 'deepgram', category: 'Transcription', totalCostUsd: 0, audioDurationSec: 90 }), ['1.5 min Audio']);
		assert.deepStrictEqual(
			usageLines({ model: 'c', provider: 'anthropic', category: 'Processing', totalCostUsd: 0, inputTokens: 1200, outputTokens: 30 }),
			['Ein: 1,200 Tokens', 'Aus: 30 Tokens'],
		);
	});

	test('groups cards by provider in first-seen order', () => {
		const groups = groupByProvider([
			{ model: 'nova-3', provider: 'deepgram', category: 'Transcription', totalCostUsd: 0 },
			{ model: 'c', provider: 'anthropic', category: 'Processing', totalCostUsd: 0 },
		]);
		assert.deepStrictEqual(groups.map((g) => g.provider), ['Deepgram', 'Anthropic']);
	});
});

suite('costs (macOS): MacCostTracking', () => {
	test('built after the store loaded, it keeps the stored month (no overwrite)', async () => {
		const now = at(2026, 12, 20);
		const disk: Record<string, unknown> = { [COST_RECORDS_STORAGE_KEY]: [dg(at(2026, 12, 2), 0.4)] };
		const store = new LazyStore(disk);
		const ipc = fakeInvoke();
		const costs = new MacCostTracking(store, ipc.invoke, undefined, () => now);
		await store.init(); // controller.init(): store first …
		await costs.init(); // … then the tracker
		costs.trackDeepgram(60);
		await flush();
		assert.strictEqual((disk[COST_RECORDS_STORAGE_KEY] as UsageRecord[]).length, 2, 'the stored record survives');
		const last = ipc.published().slice(-1)[0].args!;
		assert.match(String(last.trayLine), /Monat \$0\.4043/);
	});

	test('a failed store load builds no tracker: nothing is recorded, the stored records stay', async () => {
		const disk: Record<string, unknown> = { [COST_RECORDS_STORAGE_KEY]: [dg(Date.now(), 1)] };
		const store = Object.assign(new LazyStore(disk), { loadFailed: true }); // cache stays empty
		const ipc = fakeInvoke();
		const warnings: string[] = [];
		const notifier = { info() {}, warn: (m: string) => warnings.push(m), error() {} };
		const costs = new MacCostTracking(store, ipc.invoke, notifier);
		await costs.init();
		costs.trackDeepgram(60);
		costs.trackClaude(10, 10);
		await costs.publish();
		await flush();
		assert.strictEqual((disk[COST_RECORDS_STORAGE_KEY] as UsageRecord[]).length, 1, 'the stored month survives');
		assert.strictEqual(ipc.published().length, 0);
		assert.strictEqual(warnings.length, 1);
	});

	test('tracking before init records nothing and never writes the store', async () => {
		const disk: Record<string, unknown> = { [COST_RECORDS_STORAGE_KEY]: [dg(Date.now(), 1)] };
		const store = new LazyStore(disk);
		const costs = new MacCostTracking(store, fakeInvoke().invoke);
		costs.trackDeepgram(60);
		costs.trackClaude(10, 10);
		await flush();
		assert.strictEqual((disk[COST_RECORDS_STORAGE_KEY] as UsageRecord[]).length, 1);
	});

	test('publishes on init, every tracked cost and a reset; reset empties everything', async () => {
		const store = new LazyStore({});
		const ipc = fakeInvoke();
		const costs = new MacCostTracking(store, ipc.invoke);
		await store.init();
		await costs.init();
		costs.trackClaude(1000, 100);
		await costs.reset();
		await flush();
		assert.strictEqual(ipc.published().length, 3);
		assert.deepStrictEqual(store.cache[COST_RECORDS_STORAGE_KEY], []);
		assert.match(String(ipc.published().slice(-1)[0].args!.trayLine), /Session \$0\.0000 · Monat \$0\.0000/);
	});

	test('a failing publish never throws', async () => {
		const store = new LazyStore({});
		const costs = new MacCostTracking(store, () => Promise.reject(new Error('ipc down')));
		await store.init();
		await costs.init();
		costs.trackDeepgram(5);
		await costs.publish();
	});
});
