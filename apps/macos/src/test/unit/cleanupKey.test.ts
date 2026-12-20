import * as assert from 'assert';
import * as sinon from 'sinon';

import { CleanupKeyGate, ANTHROPIC_API_KEY_STORAGE_KEY } from '../../cleanupKey';
import { useUiLanguage } from './uiLanguageHook';

function fakeStore(stored: string | undefined) {
	return {
		get: sinon.stub().resolves(stored),
		store: sinon.stub().resolves(),
		delete: sinon.stub().resolves(),
	};
}

suite('CleanupKeyGate', () => {
	useUiLanguage('en');

	test('a stored key needs no prompt', async () => {
		const store = fakeStore('sk-ant-stored');
		const ask = sinon.stub().resolves('unused');
		const gate = new CleanupKeyGate(store, ask);

		await gate.prepare();

		assert.strictEqual(store.get.calledWith(ANTHROPIC_API_KEY_STORAGE_KEY), true);
		assert.strictEqual(ask.called, false);
		assert.strictEqual(gate.take(), undefined);
	});

	test('a missing key is asked for up front, stored, and handed to the cleanup prompt once', async () => {
		const store = fakeStore(undefined);
		const ask = sinon.stub().resolves('sk-ant-new');
		const gate = new CleanupKeyGate(store, ask);

		await gate.prepare();

		assert.strictEqual(store.store.calledWith(ANTHROPIC_API_KEY_STORAGE_KEY, 'sk-ant-new'), true);
		assert.strictEqual(gate.take(), 'sk-ant-new', 'covers a failed Keychain save for this run');
		assert.strictEqual(gate.take(), undefined, 'consumed');
	});

	test('the flow signal reaches the prompt, so an aborted flow cannot open a late form', async () => {
		const ask = sinon.stub().resolves(undefined);
		const gate = new CleanupKeyGate(fakeStore(undefined), ask);
		const abort = new AbortController();

		await assert.rejects(gate.prepare(abort.signal));

		assert.strictEqual(ask.firstCall.args[0], abort.signal);
	});

	test('a cancelled prompt rejects, so cleanup is skipped', async () => {
		const gate = new CleanupKeyGate(fakeStore(undefined), sinon.stub().resolves(undefined));

		await assert.rejects(gate.prepare(), /Anthropic API key required/);
	});

	test('a Keychain read failure rejects (cleanup skipped) without prompting', async () => {
		const store = fakeStore(undefined);
		store.get.rejects(new Error('could not read the API key from the Keychain'));
		const ask = sinon.stub().resolves('unused');
		const gate = new CleanupKeyGate(store, ask);

		await assert.rejects(gate.prepare(), /Keychain/);
		assert.strictEqual(ask.called, false);
	});

	test('a key left over from an earlier run is not reused once a stored key exists', async () => {
		const store = fakeStore(undefined);
		const gate = new CleanupKeyGate(store, sinon.stub().resolves('sk-ant-old'));
		await gate.prepare();
		store.get.resolves('sk-ant-stored');

		await gate.prepare();

		assert.strictEqual(gate.take(), undefined);
	});
});
