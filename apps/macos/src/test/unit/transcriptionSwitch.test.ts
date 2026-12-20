import * as assert from 'assert';
import * as sinon from 'sinon';

import {
	TranscriptionSwitch,
	OFFLINE_SENTINEL,
	LOCAL_TRANSCRIBE_TIMEOUT_MS,
	CLOUD_TRANSCRIBE_TIMEOUT_MS,
	providerKind,
} from '../../transcriptionSwitch';
import { useUiLanguage } from './uiLanguageHook';
import { NoSpeechError } from '@verba/core';
import { DeepgramTauriProvider } from '../../deepgramTauriProvider';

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

	test('providerKind: only the two known values, never a cloud default', () => {
		assert.strictEqual(providerKind('local'), 'local');
		assert.strictEqual(providerKind('deepgram'), 'deepgram');
		assert.strictEqual(providerKind('Local'), undefined);
		assert.strictEqual(providerKind(''), undefined);
	});

	test('an unknown provider fails the dictation and sends nothing', async () => {
		provider = 'whisper';
		await sw.prepareApiKey();
		await assert.rejects(sw.transcribe('/a.wav'), /unknown transcription provider “whisper”.*Nothing was sent/);
		assert.ok(cloud.prepareApiKey.notCalled);
		assert.ok(cloud.transcribe.notCalled);
		assert.ok(local.transcribe.notCalled);
	});

	test('with a downloaded local model, Deepgram mode leaves room for a full fallback', async () => {
		assert.strictEqual(sw.timeoutMs(), undefined, 'not known yet → controller default');
		await sw.refreshLocalReady();
		assert.strictEqual(sw.timeoutMs(), CLOUD_TRANSCRIBE_TIMEOUT_MS + LOCAL_TRANSCRIBE_TIMEOUT_MS);
		local.isReady.resolves(false);
		await sw.refreshLocalReady();
		assert.strictEqual(sw.timeoutMs(), undefined);
	});

	test('kind() is local while the fallback runs (timeout message), deepgram afterwards', async () => {
		let release: (v: { text: string }) => void = () => {};
		cloud.transcribe.rejects(new Error(OFFLINE_SENTINEL));
		local.transcribe.returns(new Promise((r) => { release = r; }));
		const pending = sw.transcribe('/a.wav');
		await new Promise((r) => setTimeout(r, 0));
		assert.strictEqual(sw.kind(), 'local');
		release({ text: 'x' });
		await pending;
		assert.strictEqual(sw.kind(), 'deepgram');
	});

	test('a failing fallback names both causes', async () => {
		cloud.transcribe.rejects(new Error(`${OFFLINE_SENTINEL}: dns error`));
		local.transcribe.rejects(new Error('Transcription failed: could not load the whisper model'));
		await assert.rejects(sw.transcribe('/a.wav'), {
			message: 'Transcription failed: Deepgram is unreachable (dns error), and the local transcription failed too: could not load the whisper model',
		});
	});

	test('no speech in the fallback stays "no speech"', async () => {
		cloud.transcribe.rejects(new Error(OFFLINE_SENTINEL));
		local.transcribe.rejects(new NoSpeechError('/a.wav'));
		await assert.rejects(sw.transcribe('/a.wav'), NoSpeechError);
	});

	test('the real Deepgram provider passes the offline sentinel through to the fallback', async () => {
		const invoke = sinon.stub();
		invoke.withArgs('deepgram_transcribe').callsFake(() => Promise.reject(`${OFFLINE_SENTINEL}: error sending request`));
		const secrets = { get: sinon.stub().resolves('k'), store: sinon.stub().resolves(), delete: sinon.stub().resolves() };
		const dg = new DeepgramTauriProvider(secrets, sinon.stub(), invoke);
		const real = new TranscriptionSwitch(() => 'deepgram', dg, local);
		const result = await real.transcribe('/a.wav');
		assert.strictEqual(result.offlineFallback, true);
		assert.ok(local.transcribe.calledOnce);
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
