import * as assert from 'assert';
import * as sinon from 'sinon';
import { CleanupConnectionError, LocalCleanupUnavailableError } from '@verba/core';
import { CleanupSwitch } from '../../cleanupSwitch';
import { useUiLanguage } from './uiLanguageHook';

suite('CleanupSwitch (VERBA-15)', () => {
	useUiLanguage('en');
	let provider: string;
	let cloud: { prepareApiKey: sinon.SinonStub; process: sinon.SinonStub };
	let local: { process: sinon.SinonStub; isReady: sinon.SinonStub };
	let sw: CleanupSwitch;

	setup(() => {
		provider = 'claude';
		cloud = { prepareApiKey: sinon.stub().resolves(), process: sinon.stub().resolves('by claude') };
		local = { process: sinon.stub().resolves('by local'), isReady: sinon.stub().resolves(true) };
		sw = new CleanupSwitch(() => provider, cloud, local);
	});

	test('claude: Claude cleans, the local model is not touched', async () => {
		await sw.prepareApiKey();
		assert.deepStrictEqual(await sw.process('raw', undefined), { text: 'by claude', cleanedBy: 'claude' });
		assert.ok(cloud.prepareApiKey.calledOnce);
		assert.ok(local.process.notCalled);
	});

	test('local: no key, no cloud call, the local model cleans', async () => {
		provider = 'local';
		await sw.prepareApiKey();
		assert.deepStrictEqual(await sw.process('raw', { detectedLanguage: undefined }), { text: 'by local', cleanedBy: 'local' });
		assert.ok(cloud.prepareApiKey.notCalled);
		assert.ok(cloud.process.notCalled);
	});

	test('local: Ollama down is an error, never a switch to Claude', async () => {
		provider = 'local';
		local.process.rejects(new LocalCleanupUnavailableError('connection refused'));
		await assert.rejects(() => sw.process('raw', undefined), LocalCleanupUnavailableError);
		assert.ok(cloud.process.notCalled);
	});

	test('an unknown provider is refused before anything is sent', async () => {
		provider = 'lokal';
		await assert.rejects(() => sw.prepareApiKey(), /unknown cleanup provider “lokal”/);
		await assert.rejects(() => sw.process('raw', undefined), /Nothing was sent/);
		assert.ok(cloud.prepareApiKey.notCalled);
		assert.ok(cloud.process.notCalled);
		assert.ok(local.process.notCalled);
	});

	test('claude unreachable + local ready: cleaned locally, flagged as offline fallback', async () => {
		cloud.process.rejects(new CleanupConnectionError('Connection error.'));
		const signal = new AbortController().signal;
		assert.deepStrictEqual(await sw.process('raw', undefined, signal), { text: 'by local', cleanedBy: 'local', offlineFallback: true });
		assert.ok(local.process.calledOnceWith('raw', undefined, signal));
	});

	test('claude unreachable + local not ready: the Claude error stands', async () => {
		const offline = new CleanupConnectionError('Connection error.');
		cloud.process.rejects(offline);
		local.isReady.resolves(false);
		await assert.rejects(() => sw.process('raw', undefined), (err: unknown) => err === offline);
		assert.ok(local.process.notCalled);
	});

	test('an API error (not a connection error) never falls back', async () => {
		cloud.process.rejects(new Error('Anthropic rate limit reached.'));
		await assert.rejects(() => sw.process('raw', undefined), /rate limit/);
		assert.ok(local.isReady.notCalled);
		assert.ok(local.process.notCalled);
	});

	test('an aborted cleanup does not start the fallback', async () => {
		const ac = new AbortController();
		cloud.process.callsFake(async () => { ac.abort(); throw new CleanupConnectionError('aborted'); });
		await assert.rejects(() => sw.process('raw', undefined, ac.signal), CleanupConnectionError);
		assert.ok(local.process.notCalled);
	});

	test('both fail: one error names Claude and the local failure', async () => {
		cloud.process.rejects(new CleanupConnectionError('Connection error.'));
		local.process.rejects(new Error('model crashed'));
		await assert.rejects(() => sw.process('raw', undefined), /Claude is unreachable .*local cleanup failed too: model crashed/);
	});
});
