import * as assert from 'assert';
import * as sinon from 'sinon';
import { NoSpeechError } from '@verba/core';

import { WhisperTauriProvider, MODEL_MISSING_SENTINEL, LOCAL_MODELS } from '../../whisperTauriProvider';
import { useUiLanguage } from './uiLanguageHook';

suite('WhisperTauriProvider (VERBA-17)', () => {
	useUiLanguage('en');
	let invoke: sinon.SinonStub;
	let provider: WhisperTauriProvider;

	setup(() => {
		invoke = sinon.stub();
		invoke.withArgs('cancel_request').resolves();
		provider = new WhisperTauriProvider('base', 'multi', invoke);
	});

	test('transcribes locally with model, language and glossary', async () => {
		invoke.withArgs('whisper_transcribe').resolves({ text: 'hallo welt', detectedLanguage: 'de' });

		const result = await provider.transcribe('/tmp/rec.wav', ['Verba']);

		assert.deepStrictEqual(result, { text: 'hallo welt', detectedLanguage: 'de' });
		const args = invoke.withArgs('whisper_transcribe').firstCall.args[1];
		assert.strictEqual(args.audioPath, '/tmp/rec.wav');
		assert.strictEqual(args.model, 'base');
		assert.strictEqual(args.language, 'multi');
		assert.deepStrictEqual(args.glossary, ['Verba']);
		assert.ok(typeof args.requestId === 'string' && args.requestId.length > 0);
	});

	test('never asks for a key or calls Deepgram', async () => {
		invoke.withArgs('whisper_transcribe').resolves({ text: 'x' });
		await provider.transcribe('/tmp/rec.wav');
		const cmds = invoke.getCalls().map((c) => c.args[0]);
		assert.deepStrictEqual(cmds, ['whisper_transcribe']);
	});

	test('follows model and language changes', async () => {
		invoke.withArgs('whisper_transcribe').resolves({ text: 'x' });
		provider.setModel('small');
		provider.setLanguage('de');
		await provider.transcribe('/tmp/rec.wav');
		const args = invoke.withArgs('whisper_transcribe').firstCall.args[1];
		assert.strictEqual(args.model, 'small');
		assert.strictEqual(args.language, 'de');
		assert.strictEqual(provider.getModel(), 'small');
	});

	test('an empty transcript is no speech', async () => {
		invoke.withArgs('whisper_transcribe').resolves({ text: '' });
		await assert.rejects(provider.transcribe('/tmp/rec.wav'), NoSpeechError);
	});

	test('a missing model says how to download it', async () => {
		invoke.withArgs('whisper_transcribe').callsFake(() => Promise.reject(`${MODEL_MISSING_SENTINEL}:base`));
		await assert.rejects(provider.transcribe('/tmp/rec.wav'), (err: Error) => {
			assert.match(err.message, /^Transcription failed: /);
			assert.match(err.message, /"base"|“base”/);
			assert.match(err.message, /Local model/);
			return true;
		});
	});

	test('an unknown model is rejected before invoking', async () => {
		provider.setModel('huge');
		await assert.rejects(provider.transcribe('/tmp/rec.wav'), /unknown local model/);
		assert.strictEqual(invoke.callCount, 0);
	});

	test('other errors keep one "Transcription failed" prefix', async () => {
		invoke.withArgs('whisper_transcribe').onFirstCall().rejects(new Error('whisper failed: boom'));
		await assert.rejects(provider.transcribe('/tmp/rec.wav'), { message: 'Transcription failed: whisper failed: boom' });
		invoke.withArgs('whisper_transcribe').onSecondCall().callsFake(() => Promise.reject('Transcription failed: x'));
		await assert.rejects(provider.transcribe('/tmp/rec.wav'), { message: 'Transcription failed: x' });
	});

	test('an abort before dispatch rejects without invoking', async () => {
		const ac = new AbortController();
		ac.abort();
		await assert.rejects(provider.transcribe('/tmp/rec.wav', [], ac.signal), { name: 'AbortError' });
		assert.strictEqual(invoke.callCount, 0);
	});

	test('a mid-flight abort cancels the native run with the same request id', async () => {
		let release: (v: unknown) => void = () => {};
		invoke.withArgs('whisper_transcribe').returns(new Promise((r) => { release = r; }));
		const ac = new AbortController();
		const pending = provider.transcribe('/tmp/rec.wav', [], ac.signal);
		ac.abort();
		release({ text: 'late' });
		await pending;
		const requestId = invoke.withArgs('whisper_transcribe').firstCall.args[1].requestId;
		assert.deepStrictEqual(invoke.withArgs('cancel_request').firstCall.args[1], { requestId });
	});

	test('isReady reports the installed state and false on failure', async () => {
		invoke.withArgs('whisper_model_status').onFirstCall().resolves({ known: true, installed: true, downloading: false });
		assert.strictEqual(await provider.isReady(), true);
		invoke.withArgs('whisper_model_status').onSecondCall().rejects(new Error('ipc down'));
		assert.strictEqual(await provider.isReady(), false);
	});

	test('preload asks Rust to load the model and swallows errors', async () => {
		invoke.withArgs('whisper_preload').rejects(new Error('x'));
		provider.preload();
		await Promise.resolve();
		assert.deepStrictEqual(invoke.withArgs('whisper_preload').firstCall.args[1], { model: 'base' });
	});

	test('lists the same models as the VS Code extension', () => {
		assert.deepStrictEqual([...LOCAL_MODELS], ['tiny', 'base', 'small', 'medium', 'large-v3-turbo']);
	});
});
