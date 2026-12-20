import * as assert from 'assert';
import * as sinon from 'sinon';

import { ResilientSecretStore } from '../../adapters/resilientSecretStore';
import { useUiLanguage } from './uiLanguageHook';

function createFakeInner(): {
	get: sinon.SinonStub;
	store: sinon.SinonStub;
	delete: sinon.SinonStub;
} {
	return {
		get: sinon.stub().resolves('stored-key'),
		store: sinon.stub().resolves(),
		delete: sinon.stub().resolves(),
	};
}

suite('ResilientSecretStore', () => {
	useUiLanguage('en');

	let inner: ReturnType<typeof createFakeInner>;
	let onError: sinon.SinonStub;
	let store: ResilientSecretStore;

	setup(() => {
		inner = createFakeInner();
		onError = sinon.stub();
		store = new ResilientSecretStore(inner, onError);
	});

	test('passes successful calls through without reporting', async () => {
		assert.strictEqual(await store.get('k'), 'stored-key');
		await store.store('k', 'v');
		await store.delete('k');

		assert.strictEqual(inner.store.calledWith('k', 'v'), true);
		assert.strictEqual(inner.delete.calledWith('k'), true);
		assert.strictEqual(onError.called, false);
	});

	test('a failed read is reported and treated as "no key" so the user is prompted', async () => {
		// Tauri rejects a Rust `Err(String)` with a bare string, not an Error.
		inner.get.returns(Promise.reject('User interaction is not allowed.'));

		const result = await store.get('verba.deepgramApiKey');

		assert.strictEqual(result, undefined);
		assert.strictEqual(onError.calledOnce, true);
		assert.match(onError.firstCall.args[0], /could not read the API key from the Keychain \(User interaction is not allowed\.\)/);
	});

	test('a failed write is reported but does not reject (the typed key stays usable)', async () => {
		inner.store.rejects(new Error('denied'));

		await store.store('anthropic-api-key', 'sk-ant-x');

		assert.strictEqual(onError.calledOnce, true);
		assert.match(onError.firstCall.args[0], /could not save the API key to the Keychain \(denied\)/);
		assert.doesNotMatch(onError.firstCall.args[0], /sk-ant-x/, 'the key value must never appear in the message');
	});

	test('throw mode: a failed read rejects with a descriptive error and is not reported twice', async () => {
		const cleanupStore = new ResilientSecretStore(inner, onError, 'throw');
		inner.get.returns(Promise.reject('User canceled the operation.'));

		await assert.rejects(cleanupStore.get('anthropic-api-key'), /could not read the API key from the Keychain \(User canceled the operation\.\)/);
		assert.strictEqual(onError.called, false, 'the caller surfaces the rejection (cleanup skipped warning)');
	});

	test('a failed delete rejects (not swallowed) so a rejected key is not misreported as env-pinned', async () => {
		inner.delete.rejects(new Error('locked'));

		await assert.rejects(store.delete('verba.deepgramApiKey'), /could not remove the rejected API key from the Keychain \(locked\)/);
		assert.strictEqual(onError.called, false);
	});
});
