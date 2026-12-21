import * as assert from 'assert';
import * as sinon from 'sinon';
import { NoSpeechError, truncateKeyterms, fallbackKeyterms } from '@verba/core';

import { DeepgramTauriProvider } from '../../deepgramTauriProvider';

// Fake SecretStore matching the SecretStore interface in @verba/core's adapters.ts
function createFakeSecretStorage(): {
	get: sinon.SinonStub;
	store: sinon.SinonStub;
	delete: sinon.SinonStub;
} {
	return {
		get: sinon.stub(),
		store: sinon.stub().resolves(),
		delete: sinon.stub().resolves(),
	};
}

suite('DeepgramTauriProvider', () => {
	let secretStorage: ReturnType<typeof createFakeSecretStorage>;
	let promptForApiKey: sinon.SinonStub;
	let invoke: sinon.SinonStub;
	let provider: DeepgramTauriProvider;

	setup(() => {
		secretStorage = createFakeSecretStorage();
		secretStorage.get.resolves('stored-key');
		promptForApiKey = sinon.stub().resolves('prompted-key');
		invoke = sinon.stub();
		provider = new DeepgramTauriProvider(secretStorage, promptForApiKey, invoke);
	});

	test('transcribes successfully and passes through the stored API key', async () => {
		invoke.resolves({ text: 'hello world', detectedLanguage: 'en' });

		const result = await provider.transcribe('/tmp/rec.wav');

		assert.deepStrictEqual(result, { text: 'hello world', detectedLanguage: 'en' });
		assert.strictEqual(invoke.firstCall.args[0], 'deepgram_transcribe');
		assert.strictEqual(invoke.firstCall.args[1].apiKey, 'stored-key');
		assert.strictEqual(invoke.firstCall.args[1].audioPath, '/tmp/rec.wav');
	});

	suite('billed audio (VERBA-51)', () => {
		test('a successful request records its audio seconds once', async () => {
			invoke.resolves({ text: 'hi', audioDurationSec: 12.5 });
			await provider.transcribe('/tmp/rec.wav');
			assert.strictEqual(provider.takeBilledAudioSec(), 12.5);
			assert.strictEqual(provider.takeBilledAudioSec(), undefined, 'taking clears it');
		});

		test('an empty transcript (NoSpeechError) was billed too', async () => {
			invoke.resolves({ text: '', audioDurationSec: 3 });
			await assert.rejects(provider.transcribe('/tmp/rec.wav'), NoSpeechError);
			assert.strictEqual(provider.takeBilledAudioSec(), 3);
		});

		test('a failed request is not billed', async () => {
			invoke.rejects(new Error('Transcription failed (500): boom'));
			await assert.rejects(provider.transcribe('/tmp/rec.wav'));
			assert.strictEqual(provider.takeBilledAudioSec(), undefined);
		});

		test('a missing duration records nothing', async () => {
			invoke.resolves({ text: 'hi' });
			await provider.transcribe('/tmp/rec.wav');
			assert.strictEqual(provider.takeBilledAudioSec(), undefined);
		});
	});

	test('prepareApiKey resolves the key once and the next transcribe reuses it', async () => {
		// A failed Keychain save leaves the store empty; the prepared key must
		// still be used instead of prompting a second time inside transcribe.
		secretStorage.get.resolves(undefined);
		invoke.resolves({ text: 'hi' });

		await provider.prepareApiKey();
		await provider.transcribe('/tmp/rec.wav');

		assert.strictEqual(promptForApiKey.calledOnce, true);
		assert.strictEqual(invoke.firstCall.args[1].apiKey, 'prompted-key');
	});

	test('prepareApiKey hands its signal to the key prompt (an aborted flow opens no late form)', async () => {
		secretStorage.get.resolves(undefined);
		const abort = new AbortController();

		await provider.prepareApiKey(abort.signal);

		assert.strictEqual(promptForApiKey.firstCall.args[0], abort.signal);
	});

	test('a prepared key is consumed by one transcribe only', async () => {
		invoke.resolves({ text: 'hi' });
		secretStorage.get.resolves(undefined);
		await provider.prepareApiKey();
		await provider.transcribe('/tmp/rec.wav');

		secretStorage.get.resolves('stored-key');
		await provider.transcribe('/tmp/rec.wav');

		assert.strictEqual(invoke.secondCall.args[1].apiKey, 'stored-key');
	});

	test('truncates and forwards glossary terms as keyterms', async () => {
		invoke.resolves({ text: 'hi' });

		await provider.transcribe('/tmp/rec.wav', ['alpha', 'beta']);

		assert.deepStrictEqual(invoke.firstCall.args[1].keyterms, ['alpha', 'beta']);
	});

	test('sends no keyterms when no glossary is provided', async () => {
		invoke.resolves({ text: 'hi' });

		await provider.transcribe('/tmp/rec.wav');

		assert.deepStrictEqual(invoke.firstCall.args[1].keyterms, []);
		assert.strictEqual(invoke.firstCall.args[1].fallbackKeyterms, null);
	});

	// VERBA-82: Rust retries once with `fallbackKeyterms` on "Keyterm limit exceeded".
	const glossary = Array.from({ length: 80 }, (_, i) => `term${String(i).padStart(6, 'q')}`);

	test('forwards the fallback list for the keyterm retry (VERBA-82)', async () => {
		invoke.resolves({ text: 'hi' });

		await provider.transcribe('/tmp/rec.wav', glossary);

		const primary = truncateKeyterms(glossary);
		assert.deepStrictEqual(invoke.firstCall.args[1].keyterms, primary);
		assert.deepStrictEqual(invoke.firstCall.args[1].fallbackKeyterms, fallbackKeyterms(primary));
		assert.ok(fallbackKeyterms(primary).length < primary.length);
	});

	test('after a keyterm fallback, the same glossary goes out as its fallback at once, without retry (VERBA-82)', async () => {
		invoke.onFirstCall().resolves({ text: 'hi', audioDurationSec: 2, keytermFallback: true });
		invoke.resolves({ text: 'hi', audioDurationSec: 2 });

		await provider.transcribe('/tmp/rec.wav', glossary);
		assert.strictEqual(provider.takeBilledAudioSec(), 2, 'the duration of the kept response is passed on');
		await provider.transcribe('/tmp/rec.wav', glossary);

		const primary = truncateKeyterms(glossary);
		assert.deepStrictEqual(invoke.secondCall.args[1].keyterms, fallbackKeyterms(primary));
		assert.strictEqual(invoke.secondCall.args[1].fallbackKeyterms, null);

		// A changed glossary is sent in full again, with its own fallback.
		const changed = ['Verba', ...glossary];
		await provider.transcribe('/tmp/rec.wav', changed);
		assert.deepStrictEqual(invoke.thirdCall.args[1].keyterms, truncateKeyterms(changed));
		assert.ok(Array.isArray(invoke.thirdCall.args[1].fallbackKeyterms));
	});

	test('a keyterm limit error that ends the transcription is remembered too (VERBA-82)', async () => {
		invoke.onFirstCall().callsFake(() => Promise.reject('Transcription failed (400): Bad Request: Keyterm limit exceeded. Remove or shorten glossary terms.'));
		invoke.resolves({ text: 'hi' });

		await assert.rejects(() => provider.transcribe('/tmp/rec.wav', glossary), /Keyterm limit exceeded/);
		await provider.transcribe('/tmp/rec.wav', glossary);

		assert.deepStrictEqual(invoke.secondCall.args[1].keyterms, fallbackKeyterms(truncateKeyterms(glossary)));
		assert.strictEqual(invoke.secondCall.args[1].fallbackKeyterms, null);
	});

	test('another error does not mark the list as rejected (VERBA-82)', async () => {
		invoke.onFirstCall().callsFake(() => Promise.reject('Transcription failed (400): corrupt or unsupported data'));
		invoke.resolves({ text: 'hi' });

		await assert.rejects(() => provider.transcribe('/tmp/rec.wav', glossary));
		await provider.transcribe('/tmp/rec.wav', glossary);

		assert.deepStrictEqual(invoke.secondCall.args[1].keyterms, truncateKeyterms(glossary));
	});

	test('a successful first request does not mark the list as rejected (VERBA-82)', async () => {
		invoke.resolves({ text: 'hi' });

		await provider.transcribe('/tmp/rec.wav', glossary);
		await provider.transcribe('/tmp/rec.wav', glossary);

		assert.deepStrictEqual(invoke.secondCall.args[1].keyterms, truncateKeyterms(glossary));
	});

	test('clears the stored key and rethrows a friendly message when the sentinel arrives as an Error', async () => {
		// Keychain-sourced key: after delete, nothing resolves → generic message.
		secretStorage.get.onFirstCall().resolves('stored-key');
		secretStorage.get.onSecondCall().resolves('stored-key'); // unchanged at 401 time
		secretStorage.get.resolves(undefined);
		invoke.rejects(new Error('deepgram_unauthorized'));

		await assert.rejects(
			() => provider.transcribe('/tmp/rec.wav'),
			/Invalid Deepgram API key\. It has been removed/
		);
		assert.strictEqual(secretStorage.delete.calledOnceWith('verba.deepgramApiKey'), true);
	});

	test('clears the stored key when the raw rejection value is the bare sentinel string', async () => {
		secretStorage.get.onFirstCall().resolves('stored-key');
		secretStorage.get.onSecondCall().resolves('stored-key');
		secretStorage.get.resolves(undefined);
		invoke.callsFake(() => Promise.reject('deepgram_unauthorized'));

		await assert.rejects(
			() => provider.transcribe('/tmp/rec.wav'),
			/Invalid Deepgram API key\. It has been removed/
		);
		assert.strictEqual(secretStorage.delete.calledOnceWith('verba.deepgramApiKey'), true);
	});

	test('a failed Keychain delete of a rejected key surfaces that failure, not the env-pinned message', async () => {
		// The bad key is still in the Keychain, so probing it would wrongly blame
		// an environment variable; the delete failure must propagate instead.
		secretStorage.get.resolves('bad-stored-key');
		secretStorage.delete.rejects(new Error('could not remove the rejected API key from the Keychain (locked)'));
		invoke.rejects(new Error('deepgram_unauthorized'));

		await assert.rejects(
			() => provider.transcribe('/tmp/rec.wav'),
			(err: Error) => /could not remove the rejected API key/.test(err.message) && !/environment/.test(err.message)
		);
	});

	test('reports an env-pinned key distinctly when a key still resolves after delete', async () => {
		// A bad key sourced from the environment survives delete (which only
		// clears the Keychain), so the generic "removed / will re-prompt" message
		// would be misleading — the user must fix the env var instead.
		secretStorage.get.resolves('bad-env-key');
		invoke.rejects(new Error('deepgram_unauthorized'));

		await assert.rejects(
			() => provider.transcribe('/tmp/rec.wav'),
			/environment \(VERBA_DEEPGRAM_API_KEY \/ DEEPGRAM_API_KEY\) is invalid/
		);
		assert.strictEqual(secretStorage.delete.calledOnceWith('verba.deepgramApiKey'), true);
	});

	test('falls back to the generic message when the store cannot be probed after delete', async () => {
		secretStorage.get.onFirstCall().resolves('stored-key');
		secretStorage.get.rejects(new Error('keychain unavailable'));
		invoke.rejects(new Error('deepgram_unauthorized'));

		await assert.rejects(
			() => provider.transcribe('/tmp/rec.wav'),
			/Invalid Deepgram API key\. It has been removed/
		);
	});

	test('a 401 does not delete a key that was replaced while the request ran (VERBA-64)', async () => {
		// Sent with the old key; the key window saved a new one before the 401.
		secretStorage.get.onFirstCall().resolves('old-key');
		secretStorage.get.resolves('new-key');
		invoke.rejects(new Error('deepgram_unauthorized'));

		await assert.rejects(
			() => provider.transcribe('/tmp/rec.wav'),
			(err: Error) => /new key has been saved since/.test(err.message) && !/environment/.test(err.message)
		);
		assert.strictEqual(secretStorage.delete.called, false);
	});

	test('rejectApiKey (continuous, VERBA-65) deletes the refused key', async () => {
		const message = await provider.rejectApiKey('stored-key');
		sinon.assert.calledOnce(secretStorage.delete);
		assert.doesNotMatch(message, /new key has been saved since/);
	});

	test('rejectApiKey keeps a key that was replaced meanwhile (VERBA-64)', async () => {
		secretStorage.get.resolves('new-key');
		const message = await provider.rejectApiKey('old-key');
		assert.strictEqual(secretStorage.delete.called, false);
		assert.match(message, /new key has been saved since/);
	});

	test('does not clear the stored key for a non-sentinel error', async () => {
		invoke.rejects(new Error('network down'));

		await assert.rejects(() => provider.transcribe('/tmp/rec.wav'), /Transcription failed: network down/);
		assert.strictEqual(secretStorage.delete.called, false);
	});

	test('does not double-prefix an already-prefixed error message', async () => {
		invoke.rejects(new Error('Transcription failed: could not read recording'));

		await assert.rejects(
			() => provider.transcribe('/tmp/rec.wav'),
			/^Error: Transcription failed: could not read recording$/
		);
	});

	test('prompts for and stores a new key when none is stored', async () => {
		secretStorage.get.resolves(undefined);
		invoke.resolves({ text: 'hi' });

		await provider.transcribe('/tmp/rec.wav');

		assert.strictEqual(promptForApiKey.called, true);
		assert.strictEqual(secretStorage.store.calledOnceWith('verba.deepgramApiKey', 'prompted-key'), true);
		assert.strictEqual(invoke.firstCall.args[1].apiKey, 'prompted-key');
	});

	test('throws without invoking the command when the key prompt is cancelled', async () => {
		secretStorage.get.resolves(undefined);
		promptForApiKey.resolves(undefined);

		await assert.rejects(() => provider.transcribe('/tmp/rec.wav'), /Deepgram API key required for transcription\./);
		assert.strictEqual(invoke.called, false);
	});

	test('rejects an empty transcript via validateTranscript', async () => {
		invoke.resolves({ text: '' });

		await assert.rejects(() => provider.transcribe('/tmp/rec.wav'), /No speech detected in recording\./);
	});

	test('passes the default language "multi" in the transcribe request', async () => {
		invoke.resolves({ text: 'hi' });
		await provider.transcribe('/tmp/rec.wav');
		assert.strictEqual(invoke.firstCall.args[1].language, 'multi');
	});

	test('passes a configured language in the transcribe request', async () => {
		invoke.resolves({ text: 'hi' });
		const deProvider = new DeepgramTauriProvider(secretStorage, promptForApiKey, invoke, 'de');
		await deProvider.transcribe('/tmp/rec.wav');
		assert.strictEqual(invoke.firstCall.args[1].language, 'de');
	});

	test('setLanguage changes the language used by the next transcribe', async () => {
		invoke.resolves({ text: 'hi' });
		provider.setLanguage('de');
		await provider.transcribe('/tmp/rec.wav');
		assert.strictEqual(invoke.firstCall.args[1].language, 'de');
	});

	test('rejects a pre-aborted signal without invoking the command', async () => {
		const ac = new AbortController();
		ac.abort();

		await assert.rejects(
			() => provider.transcribe('/tmp/rec.wav', undefined, ac.signal),
			(err: Error) => err.name === 'AbortError',
		);
		assert.strictEqual(invoke.called, false);
	});

	test('bridges a mid-flight abort to cancel_request with the same requestId', async () => {
		// Mirrors the Anthropic path (TF-521): the controller's withTranscribeTimeout
		// aborts the signal on a stall, and the provider must fire cancel_request so
		// the native deepgram_transcribe reqwest is stopped instead of running to the
		// 30s timeout and still billing Deepgram.
		const ac = new AbortController();
		let capturedRequestId: string | undefined;
		let resolveInvoke: (v: { text: string; detectedLanguage?: string }) => void = () => {};
		invoke.withArgs('deepgram_transcribe').callsFake((_cmd: string, args: { requestId?: string }) => {
			capturedRequestId = args.requestId;
			return new Promise((resolve) => { resolveInvoke = resolve as typeof resolveInvoke; });
		});
		invoke.withArgs('cancel_request').resolves(undefined);

		const p = provider.transcribe('/tmp/rec.wav', undefined, ac.signal);
		await Promise.resolve(); // resolveApiKey + reach the deepgram_transcribe call
		await Promise.resolve();
		assert.ok(capturedRequestId, 'a requestId was minted and sent to deepgram_transcribe');

		ac.abort();
		await Promise.resolve();

		const cancelCall = invoke.getCalls().find((c) => c.args[0] === 'cancel_request');
		assert.ok(cancelCall, 'cancel_request was invoked on abort');
		assert.strictEqual((cancelCall!.args[1] as { requestId: string }).requestId, capturedRequestId);

		resolveInvoke({ text: 'hello world', detectedLanguage: 'en' });
		await p;
	});
});
