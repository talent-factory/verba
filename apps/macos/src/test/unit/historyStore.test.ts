import * as assert from 'assert';
import * as sinon from 'sinon';
import { TauriHistoryStore, policyOf } from '../../adapters/historyStore';
import { DEFAULT_HISTORY_CONFIG, type HistoryConfig } from '../../history/historyConfig';
import type { HistoryEntryInput } from '../../history/historyEntry';

const ENTRY: HistoryEntryInput = {
	createdAt: 1, rawTranscript: 'a', cleanedText: 'a', templateName: null, cleanupStatus: 'cleaned',
	delivery: 'pasted', intent: 'insert', targetBundleId: null, targetAppName: null, detectedLanguage: null,
};

suite('TauriHistoryStore retention guard (VERBA-13)', () => {
	const untrusted: HistoryConfig = { ...DEFAULT_HISTORY_CONFIG, retentionDays: 0, pruneAllowed: false };

	test('a disabled history (also: malformed config) records nothing', async () => {
		const invoke = sinon.stub().resolves(1);
		await new TauriHistoryStore(invoke, () => ({ ...DEFAULT_HISTORY_CONFIG, enabled: false })).record(ENTRY, '/c/x.wav');
		assert.strictEqual(invoke.called, false);
	});

	test('prune is skipped while pruning is not allowed', async () => {
		const invoke = sinon.stub().resolves(0);
		await new TauriHistoryStore(invoke, () => untrusted).prune();
		assert.strictEqual(invoke.called, false);
	});

	test('prune runs with the configured limits when allowed', async () => {
		const invoke = sinon.stub().resolves(0);
		await new TauriHistoryStore(invoke, () => DEFAULT_HISTORY_CONFIG).prune();
		assert.deepStrictEqual(invoke.firstCall.args, ['history_prune', { policy: { retentionDays: 90, maxEntries: 5000, saveAudio: false } }]);
	});

	test('an insert under an untrusted config sends no limits, so its prune deletes nothing', async () => {
		const invoke = sinon.stub().resolves(1);
		await new TauriHistoryStore(invoke, () => ({ ...untrusted, enabled: true, saveAudio: true })).record(ENTRY, '/c/verba-capture-1-0.wav');
		assert.deepStrictEqual(invoke.firstCall.args[1].policy, { retentionDays: 0, maxEntries: 0, saveAudio: true });
		assert.strictEqual(invoke.firstCall.args[1].audioPath, '/c/verba-capture-1-0.wav');
		assert.deepStrictEqual(policyOf(untrusted), { retentionDays: 0, maxEntries: 0, saveAudio: false });
	});
});
