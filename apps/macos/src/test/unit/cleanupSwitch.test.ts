import * as assert from 'assert';
import * as sinon from 'sinon';
import { CleanupConnectionError, LocalCleanupUnavailableError } from '@verba/core';
import { CleanupSwitch, syncLocalCleanup, type CleanupRoute } from '../../cleanupSwitch';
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
		const route: CleanupRoute = {};
		assert.strictEqual(await sw.process('raw', undefined, undefined, route), 'by claude');
		assert.deepStrictEqual(route, { cleanedBy: 'claude', offlineFallback: false });
		assert.ok(cloud.prepareApiKey.calledOnce);
		assert.ok(local.process.notCalled);
	});

	test('local: no key, no cloud call, the local model cleans', async () => {
		provider = 'local';
		await sw.prepareApiKey();
		const route: CleanupRoute = {};
		assert.strictEqual(await sw.process('raw', { detectedLanguage: undefined }, undefined, route), 'by local');
		assert.deepStrictEqual(route, { cleanedBy: 'local', offlineFallback: false });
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
		const route: CleanupRoute = {};
		assert.strictEqual(await sw.process('raw', undefined, signal, route), 'by local');
		assert.deepStrictEqual(route, { cleanedBy: 'local', offlineFallback: true });
		assert.ok(local.process.calledOnceWith('raw', undefined, signal));
	});

	test('progress reaches Claude only; the local model gets none (VERBA-66)', async () => {
		const onProgress = sinon.stub();
		await sw.process('raw', undefined, undefined, {}, onProgress);
		assert.strictEqual(cloud.process.firstCall.args[3], onProgress);

		provider = 'local';
		await sw.process('raw', undefined, undefined, {}, onProgress);
		assert.strictEqual(local.process.firstCall.args.length, 3);
		assert.ok(onProgress.notCalled);
	});

	test('offline fallback resets the Claude count to 0 before the local model runs (VERBA-66)', async () => {
		const onProgress = sinon.stub();
		cloud.process.callsFake(async (_t: string, _c: unknown, _s: unknown, report: (n: number) => void) => {
			report(17);
			throw new CleanupConnectionError('Connection error.');
		});
		local.process.callsFake(async () => {
			assert.deepStrictEqual(onProgress.args, [[17], [0]], 'reset happens before the local run');
			return 'by local';
		});

		assert.strictEqual(await sw.process('raw', undefined, undefined, {}, onProgress), 'by local');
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

	test('the route says "local" while the local model is still running (a timeout can name it)', async () => {
		provider = 'local';
		const route: CleanupRoute = {};
		let during: CleanupRoute | undefined;
		local.process.callsFake(async () => { during = { ...route }; return 'by local'; });
		await sw.process('raw', undefined, undefined, route);
		assert.deepStrictEqual(during, { cleanedBy: 'local', offlineFallback: false });
	});

	test('an abort during the local fallback rethrows the local error unchanged (no combined message)', async () => {
		const ac = new AbortController();
		cloud.process.rejects(new CleanupConnectionError('Connection error.'));
		const aborted = new DOMException('aborted', 'AbortError');
		// A stalled local run that only ends when the cleanup timeout aborts it.
		local.process.callsFake((_t: string, _c: unknown, signal: AbortSignal) => new Promise((_resolve, reject) => {
			signal.addEventListener('abort', () => reject(aborted), { once: true });
		}));
		const route: CleanupRoute = {};
		const run = sw.process('raw', undefined, ac.signal, route);
		await new Promise(r => setTimeout(r, 5));
		assert.deepStrictEqual(route, { cleanedBy: 'local', offlineFallback: true });
		ac.abort();
		await assert.rejects(run, (err: unknown) => err === aborted);
	});

	test('an abort while checking the local model keeps the Claude error', async () => {
		const ac = new AbortController();
		const offline = new CleanupConnectionError('Connection error.');
		cloud.process.rejects(offline);
		local.isReady.callsFake(async () => { ac.abort(); return false; });
		await assert.rejects(() => sw.process('raw', undefined, ac.signal), (err: unknown) => err === offline);
		assert.ok(local.process.notCalled);
	});

	test('Claude reachable but returning the raw transcript never triggers the fallback', async () => {
		cloud.process.resolves('raw');
		assert.strictEqual(await sw.process('raw', undefined), 'raw');
		assert.ok(local.isReady.notCalled);
	});

	test('both fail: one error names Claude and the local failure', async () => {
		cloud.process.rejects(new CleanupConnectionError('Connection error.'));
		local.process.rejects(new Error('model crashed'));
		await assert.rejects(() => sw.process('raw', undefined), /Claude is unreachable .*local cleanup failed too: model crashed/);
	});
});

suite('syncLocalCleanup (VERBA-15)', () => {
	function ports(preload: () => Promise<void> = async () => {}) {
		return {
			setModel: sinon.stub(),
			preload: sinon.spy(preload),
			setActive: sinon.stub(),
			notReady: sinon.stub(),
		};
	}
	const flush = () => new Promise(r => setTimeout(r, 0));

	test('claude: sets the model, no local hint, no preload', () => {
		const p = ports();
		assert.strictEqual(syncLocalCleanup({ cleanupProvider: 'claude', cleanupLocalModel: 'm' }, p, undefined), undefined);
		assert.ok(p.setModel.calledOnceWith('m'));
		assert.ok(p.setActive.calledOnceWith(false));
		assert.ok(p.preload.notCalled);
	});

	test('an unknown provider is not treated as local', () => {
		const p = ports();
		syncLocalCleanup({ cleanupProvider: ' local', cleanupLocalModel: 'm' }, p, undefined);
		assert.ok(p.setActive.calledOnceWith(false));
	});

	test('local: hint on, model preloaded', async () => {
		const p = ports();
		assert.strictEqual(syncLocalCleanup({ cleanupProvider: 'local', cleanupLocalModel: 'm' }, p, undefined), 'm');
		await flush();
		assert.ok(p.setActive.calledOnceWith(true));
		assert.ok(p.preload.calledOnce);
		assert.ok(p.notReady.notCalled);
	});

	test('a failing preload is reported once per selected model', async () => {
		const p = ports(async () => { throw new Error('model "m" is not installed'); });
		const key = syncLocalCleanup({ cleanupProvider: 'local', cleanupLocalModel: 'm' }, p, undefined);
		await flush();
		assert.ok(p.notReady.calledOnceWith('model "m" is not installed'));
		syncLocalCleanup({ cleanupProvider: 'local', cleanupLocalModel: 'm' }, p, key);
		await flush();
		assert.strictEqual(p.notReady.callCount, 1, 'an unrelated config change does not repeat it');
		syncLocalCleanup({ cleanupProvider: 'local', cleanupLocalModel: 'other' }, p, key);
		await flush();
		assert.strictEqual(p.notReady.callCount, 2, 'a newly chosen model is checked again');
	});
});
