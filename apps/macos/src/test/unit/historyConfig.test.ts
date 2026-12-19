import * as assert from 'assert';
import * as sinon from 'sinon';
import { DEFAULT_HISTORY_CONFIG, resolveHistoryConfig } from '../../history/historyConfig';
import { loadConfig, ObjectConfigProvider } from '../../config/verbaConfig';

const resolve = (obj: Record<string, unknown>) => resolveHistoryConfig(new ObjectConfigProvider(obj));

suite('resolveHistoryConfig (VERBA-13)', () => {
	test('defaults: on, 90 days, 5000 entries, no audio', () => {
		assert.deepStrictEqual(resolve({}), { enabled: true, retentionDays: 90, maxEntries: 5000, saveAudio: false, pruneAllowed: true });
		assert.deepStrictEqual(resolve({}), DEFAULT_HISTORY_CONFIG);
	});

	test('reads valid values', () => {
		assert.deepStrictEqual(
			resolve({ history: { enabled: false, retentionDays: 0, maxEntries: 20, saveAudio: true } }),
			{ enabled: false, retentionDays: 0, maxEntries: 20, saveAudio: true, pruneAllowed: true },
		);
	});

	test('wrong types fall back per key; an unclear enabled value means off', () => {
		assert.deepStrictEqual(
			resolve({ history: { enabled: 'no', retentionDays: '30', maxEntries: null, saveAudio: 'true' } }),
			{ ...DEFAULT_HISTORY_CONFIG, enabled: false, pruneAllowed: false },
		);
	});

	test('an attempted opt-out in any unreadable form switches history off', () => {
		const withRaw = (obj: Record<string, unknown>) => resolveHistoryConfig(new ObjectConfigProvider(obj), obj);
		for (const enabled of ['false', 0, 'no', null]) {
			assert.strictEqual(withRaw({ history: { enabled } }).enabled, false, JSON.stringify(enabled));
		}
		const flat = withRaw({ 'history.enabled': false });
		assert.strictEqual(flat.enabled, false);
		assert.strictEqual(flat.pruneAllowed, false);
		for (const history of [false, 'off', [1], null]) {
			const c = withRaw({ history });
			assert.strictEqual(c.enabled, false, JSON.stringify(history));
			assert.strictEqual(c.pruneAllowed, false, JSON.stringify(history));
		}
		assert.strictEqual(withRaw({ history: { enabled: true } }).enabled, true);
		assert.strictEqual(withRaw({}).enabled, true);
	});

	test('maxEntries above the maximum forbids pruning instead of being lowered', () => {
		assert.strictEqual(resolve({ history: { maxEntries: 200_000 } }).pruneAllowed, false);
		assert.strictEqual(resolve({ history: { maxEntries: 100_000 } }).pruneAllowed, true);
	});

	test('maxEntries 0 means no limit; 1-9 and negatives forbid pruning instead of being raised to 10', () => {
		const zero = resolve({ history: { maxEntries: 0 } });
		assert.strictEqual(zero.maxEntries, 0);
		assert.strictEqual(zero.pruneAllowed, true);
		for (const v of [1, 5, 9, -3]) {
			assert.strictEqual(resolve({ history: { maxEntries: v } }).pruneAllowed, false, String(v));
		}
		assert.strictEqual(resolve({ history: { maxEntries: 10 } }).pruneAllowed, true);
	});

	test('an invalid retention value forbids pruning; other wrong keys do not', () => {
		assert.strictEqual(resolve({ history: { retentionDays: '0' } }).pruneAllowed, false);
		assert.strictEqual(resolve({ history: { maxEntries: 'many' } }).pruneAllowed, false);
		assert.strictEqual(resolve({ history: { saveAudio: 'yes', enabled: true } }).pruneAllowed, true);
		assert.strictEqual(resolve({ history: { retentionDays: -5 } }).pruneAllowed, true);
	});

	test('numbers are clamped and floored', () => {
		const c = resolve({ history: { retentionDays: -5, maxEntries: 12.7 } });
		assert.strictEqual(c.retentionDays, 0);
		assert.strictEqual(c.maxEntries, 12);
		const huge = resolve({ history: { maxEntries: 1e12 } });
		assert.strictEqual(huge.pruneAllowed, false, 'a lowered cap would delete entries');
		assert.strictEqual(resolve({ history: { retentionDays: Number.NaN } }).retentionDays, 90);
	});

	test('a VS Code style verba.history key is ignored (macOS schema has no prefix)', () => {
		assert.strictEqual(resolve({ 'verba.history': { saveAudio: true } }).saveAudio, false);
	});

	test('loadConfig carries the history section, also for a malformed file', async () => {
		const ok = await loadConfig(sinon.stub().resolves(JSON.stringify({ history: { saveAudio: true } })));
		assert.strictEqual(ok.history.saveAudio, true);
		const bad = await loadConfig(sinon.stub().resolves('{ nope'));
		assert.deepStrictEqual(bad.history, { ...DEFAULT_HISTORY_CONFIG, pruneAllowed: false, enabled: false });
		// an opt-out in a file that no longer parses must not turn recording back on
		const optOut = await loadConfig(sinon.stub().resolves('{ "history": { "enabled": false }, }'));
		assert.strictEqual(optOut.history.enabled, false);
		const unreadable = await loadConfig(sinon.stub().rejects(new Error('io')));
		assert.strictEqual(unreadable.history.pruneAllowed, false);
		assert.strictEqual(unreadable.history.enabled, false);
		for (const notAnObject of ['[1, 2]', '"text"', '42', 'null']) {
			const onMalformed = sinon.spy();
			const c = await loadConfig(sinon.stub().resolves(notAnObject), onMalformed);
			assert.strictEqual(c.history.pruneAllowed, false, notAnObject);
			assert.strictEqual(c.history.enabled, false, notAnObject);
			assert.ok(onMalformed.calledOnce, notAnObject);
		}
	});
});
