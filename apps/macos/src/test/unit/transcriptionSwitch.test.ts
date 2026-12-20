import * as assert from 'assert';
import * as sinon from 'sinon';

import {
	TranscriptionSwitch,
	OFFLINE_SENTINEL,
	LOCAL_TRANSCRIBE_TIMEOUT_MS,
	providerKind,
} from '../../transcriptionSwitch';
import { useUiLanguage } from './uiLanguageHook';

suite('TranscriptionSwitch (VERBA-17)', () => {
	useUiLanguage('en');
	let provider: string;
	let cloud: { prepareApiKey: sinon.SinonStub; transcribe: sinon.SinonStub; takeBilledAudioSec: sinon.SinonStub };
	let local: { transcribe: sinon.SinonStub; isReady: sinon.SinonStub };
	let sw: TranscriptionSwitch;

	setup(() => {
		provider = 'deepgram';
		cloud = {
			prepareApiKey: sinon.stub().resolves(),
			transcribe: sinon.stub().resolves({ text: 'cloud' }),
			takeBilledAudioSec: sinon.stub().returns(4),
		};
		local = { transcribe: sinon.stub().resolves({ text: 'local', detectedLanguage: 'de' }), isReady: sinon.stub().resolves(true) };
		sw = new TranscriptionSwitch(() => provider, cloud, local);
	});

	test('providerKind: only "local" is local', () => {
		assert.strictEqual(providerKind('local'), 'local');
		assert.strictEqual(providerKind('deepgram'), 'deepgram');
		assert.strictEqual(providerKind('openai'), 'deepgram');
		assert.strictEqual(providerKind(''), 'deepgram');
	});

	test('deepgram: uses the cloud, its key and its default timeout', async () => {
		await sw.prepareApiKey();
		const result = await sw.transcribe('/a.wav', ['X']);
		assert.deepStrictEqual(result, { text: 'cloud' });
		assert.ok(cloud.prepareApiKey.calledOnce);
		assert.deepStrictEqual(cloud.transcribe.firstCall.args.slice(0, 2), ['/a.wav', ['X']]);
		assert.ok(local.transcribe.notCalled);
		assert.strictEqual(sw.timeoutMs(), undefined);
		assert.strictEqual(sw.kind(), 'deepgram');
		assert.strictEqual(sw.takeBilledAudioSec(), 4);
	});

	test('local: no key prompt, no cloud call, longer timeout', async () => {
		provider = 'local';
		await sw.prepareApiKey();
		const result = await sw.transcribe('/a.wav', ['X']);
		assert.deepStrictEqual(result, { text: 'local', detectedLanguage: 'de' });
		assert.ok(cloud.prepareApiKey.notCalled, 'no Deepgram key prompt in local mode');
		assert.ok(cloud.transcribe.notCalled, 'audio never goes to Deepgram in local mode');
		assert.strictEqual(sw.timeoutMs(), LOCAL_TRANSCRIBE_TIMEOUT_MS);
		assert.strictEqual(sw.kind(), 'local');
	});

	test('local: a local error is never retried in the cloud', async () => {
		provider = 'local';
		local.transcribe.rejects(new Error('Transcription failed: model missing'));
		await assert.rejects(sw.transcribe('/a.wav'), /model missing/);
		assert.ok(cloud.transcribe.notCalled);
	});

	test('the provider is read per call (tray switch applies at once)', async () => {
		await sw.transcribe('/a.wav');
		provider = 'local';
		await sw.transcribe('/b.wav');
		assert.ok(cloud.transcribe.calledOnce);
		assert.ok(local.transcribe.calledOnce);
	});

	test('deepgram offline + local model: falls back and flags it', async () => {
		cloud.transcribe.rejects(new Error(`Transcription failed: ${OFFLINE_SENTINEL}: dns error`));
		const result = await sw.transcribe('/a.wav', ['X']);
		assert.deepStrictEqual(result, { text: 'local', detectedLanguage: 'de', offlineFallback: true });
		assert.deepStrictEqual(local.transcribe.firstCall.args.slice(0, 2), ['/a.wav', ['X']]);
	});

	test('deepgram offline without a local model: says how to go offline', async () => {
		local.isReady.resolves(false);
		cloud.transcribe.callsFake(() => Promise.reject(`${OFFLINE_SENTINEL}: connection refused`));
		await assert.rejects(sw.transcribe('/a.wav'), (err: Error) => {
			assert.match(err.message, /^Transcription failed: Deepgram is unreachable \(connection refused\)/);
			assert.match(err.message, /Local model/);
			return true;
		});
		assert.ok(local.transcribe.notCalled);
	});

	test('a bare offline sentinel still yields a readable message', async () => {
		local.isReady.resolves(false);
		cloud.transcribe.rejects(new Error(OFFLINE_SENTINEL));
		await assert.rejects(sw.transcribe('/a.wav'), new RegExp(`unreachable \\(${OFFLINE_SENTINEL}\\)`));
	});

	test('other Deepgram errors are not a reason to fall back', async () => {
		cloud.transcribe.rejects(new Error('Transcription failed (500): boom'));
		await assert.rejects(sw.transcribe('/a.wav'), /500/);
		assert.ok(local.isReady.notCalled);
		assert.ok(local.transcribe.notCalled);
	});

	test('an aborted flow does not fall back', async () => {
		const ac = new AbortController();
		cloud.transcribe.callsFake(async () => { ac.abort(); throw new Error(OFFLINE_SENTINEL); });
		await assert.rejects(sw.transcribe('/a.wav', [], ac.signal), new RegExp(OFFLINE_SENTINEL));
		assert.ok(local.transcribe.notCalled);
	});
});
