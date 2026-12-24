import * as assert from 'assert';
import * as sinon from 'sinon';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as child_process from 'child_process';

import { TranscriptionService } from '../../transcriptionService';
import {
	MAX_WHISPER_PROMPT_CHARS, LocalWhisperProvider, findWhisperCli, getWhisperInstallHint,
} from '../../localWhisperProvider';

// Fake SecretStorage matching vscode.SecretStorage interface
function createFakeSecretStorage(): {
	get: sinon.SinonStub;
	store: sinon.SinonStub;
	delete: sinon.SinonStub;
	onDidChange: sinon.SinonStub;
} {
	return {
		get: sinon.stub(),
		store: sinon.stub().resolves(),
		delete: sinon.stub().resolves(),
		onDidChange: sinon.stub(),
	};
}

// Fake Deepgram client
function createFakeDeepgramClient() {
	return {
		listen: {
			prerecorded: {
				transcribeFile: sinon.stub(),
			},
		},
	};
}

/** Helper to build a Deepgram pre-recorded API response structure. */
function deepgramResponse(transcript: string, detected_language?: string) {
	return {
		result: {
			results: {
				channels: [{
					alternatives: [{ transcript }],
					...(detected_language ? { detected_language } : {}),
				}]
			}
		}
	};
}

suite('TranscriptionService', () => {
	let service: TranscriptionService;
	let secretStorage: ReturnType<typeof createFakeSecretStorage>;
	let fakeClient: ReturnType<typeof createFakeDeepgramClient>;
	let promptApiKeyStub: sinon.SinonStub;

	setup(() => {
		secretStorage = createFakeSecretStorage();
		fakeClient = createFakeDeepgramClient();
		service = new TranscriptionService(secretStorage as any);
		// Inject the fake client into the Deepgram provider to avoid real API calls
		(service as any).deepgramProvider._client = fakeClient;
		// Stub the prompt method to control API key flow
		promptApiKeyStub = sinon.stub(service as any, 'promptForApiKey');
	});

	teardown(() => {
		sinon.restore();
	});

	test('has name "Deepgram Transcription"', () => {
		assert.strictEqual(service.name, 'Deepgram Transcription');
	});

	suite('process()', () => {
		test('sends WAV file to Deepgram Nova-3 and returns transcript', async () => {
			secretStorage.get.resolves('dg-test-key-123');
			fakeClient.listen.prerecorded.transcribeFile.resolves(deepgramResponse('Hello world'));
			sinon.stub(fs, 'readFileSync').returns(Buffer.from('fake-wav'));

			const result = await service.process('/tmp/test.wav');

			assert.strictEqual(result.text, 'Hello world');
			assert.ok(fakeClient.listen.prerecorded.transcribeFile.calledOnce);
			const [source, options] = fakeClient.listen.prerecorded.transcribeFile.firstCall.args;
			assert.ok(Buffer.isBuffer(source));
			assert.strictEqual(options.model, 'nova-3');
			assert.strictEqual(options.language, 'multi');
			assert.strictEqual(options.smart_format, true);
			assert.strictEqual(options.detect_language, undefined, 'detect_language collapses multi to one language (VERBA-74)');
		});

		test('uses fixed language when setLanguage is called with non-auto value', async () => {
			secretStorage.get.resolves('dg-test-key');
			fakeClient.listen.prerecorded.transcribeFile.resolves(deepgramResponse('Hallo Welt'));
			sinon.stub(fs, 'readFileSync').returns(Buffer.from('fake-wav'));

			service.setLanguage('de');
			await service.process('/tmp/test.wav');

			const [, options] = fakeClient.listen.prerecorded.transcribeFile.firstCall.args;
			assert.strictEqual(options.language, 'de');
			assert.strictEqual(options.detect_language, undefined, 'detect_language should not be set for fixed language');
		});

		test('uses multi language without detect_language when setLanguage is auto', async () => {
			secretStorage.get.resolves('dg-test-key');
			fakeClient.listen.prerecorded.transcribeFile.resolves(deepgramResponse('Hello'));
			sinon.stub(fs, 'readFileSync').returns(Buffer.from('fake-wav'));

			service.setLanguage('auto');
			await service.process('/tmp/test.wav');

			const [, options] = fakeClient.listen.prerecorded.transcribeFile.firstCall.args;
			assert.strictEqual(options.language, 'multi');
			assert.strictEqual(options.detect_language, undefined);
		});

		test('prompts for API key when none is stored', async () => {
			secretStorage.get.resolves(undefined);
			promptApiKeyStub.resolves('dg-new-key');
			fakeClient.listen.prerecorded.transcribeFile.resolves(deepgramResponse('test'));
			sinon.stub(fs, 'readFileSync').returns(Buffer.from('fake-wav'));

			await service.process('/tmp/test.wav');

			assert.ok(promptApiKeyStub.calledOnce);
			assert.ok(secretStorage.store.calledWith('verba.deepgramApiKey', 'dg-new-key'));
		});

		test('throws when user cancels API key prompt', async () => {
			secretStorage.get.resolves(undefined);
			promptApiKeyStub.resolves(undefined);

			await assert.rejects(
				() => service.process('/tmp/test.wav'),
				/Deepgram API key required/
			);
		});

		test('uses cached API key on second call', async () => {
			secretStorage.get.resolves('dg-test-key');
			fakeClient.listen.prerecorded.transcribeFile.resolves(deepgramResponse('first'));
			sinon.stub(fs, 'readFileSync').returns(Buffer.from('fake-wav'));

			await service.process('/tmp/a.wav');
			await service.process('/tmp/b.wav');

			// secretStorage.get called twice but promptApiKeyStub never called
			assert.ok(promptApiKeyStub.notCalled);
		});

		test('throws on empty transcript', async () => {
			secretStorage.get.resolves('dg-test-key');
			fakeClient.listen.prerecorded.transcribeFile.resolves(deepgramResponse(''));
			sinon.stub(fs, 'readFileSync').returns(Buffer.from('fake-wav'));

			await assert.rejects(
				() => service.process('/tmp/test.wav'),
				/No speech detected/
			);
		});

		test('clears stored key, resets client, and throws on 401 authentication error', async () => {
			secretStorage.get.resolves('dg-bad-key');
			const authError = new Error('Incorrect API key provided');
			(authError as any).status = 401;
			fakeClient.listen.prerecorded.transcribeFile.rejects(authError);
			sinon.stub(fs, 'readFileSync').returns(Buffer.from('fake-wav'));

			await assert.rejects(
				() => service.process('/tmp/test.wav'),
				/Invalid Deepgram API key/
			);
			assert.ok(secretStorage.delete.calledWith('verba.deepgramApiKey'));
			assert.strictEqual((service as any).deepgramProvider._client, null, 'client should be cleared after 401');
		});

		test('clears stored key on 403 forbidden error', async () => {
			secretStorage.get.resolves('dg-bad-key');
			const authError = new Error('Forbidden');
			(authError as any).status = 403;
			fakeClient.listen.prerecorded.transcribeFile.rejects(authError);
			sinon.stub(fs, 'readFileSync').returns(Buffer.from('fake-wav'));

			await assert.rejects(
				() => service.process('/tmp/test.wav'),
				/Invalid Deepgram API key/
			);
			assert.ok(secretStorage.delete.calledWith('verba.deepgramApiKey'));
		});

		test('throws descriptive error on network failure', async () => {
			secretStorage.get.resolves('dg-test-key');
			fakeClient.listen.prerecorded.transcribeFile.rejects(new Error('ECONNREFUSED'));
			sinon.stub(fs, 'readFileSync').returns(Buffer.from('fake-wav'));

			await assert.rejects(
				() => service.process('/tmp/test.wav'),
				/Transcription failed: ECONNREFUSED/
			);
		});

		test('throws descriptive error when Deepgram returns error response', async () => {
			secretStorage.get.resolves('dg-test-key');
			fakeClient.listen.prerecorded.transcribeFile.resolves({
				result: null,
				error: { message: 'Invalid audio format' },
			});
			sinon.stub(fs, 'readFileSync').returns(Buffer.from('fake-wav'));

			await assert.rejects(
				() => service.process('/tmp/test.wav'),
				/Transcription failed: Invalid audio format/
			);
		});

		test('throws when Deepgram returns no result', async () => {
			secretStorage.get.resolves('dg-test-key');
			fakeClient.listen.prerecorded.transcribeFile.resolves({
				result: null,
				error: null,
			});
			sinon.stub(fs, 'readFileSync').returns(Buffer.from('fake-wav'));

			await assert.rejects(
				() => service.process('/tmp/test.wav'),
				/Deepgram returned no result/
			);
		});

		test('throws silence error when transcript is only dots or ellipsis', async () => {
			secretStorage.get.resolves('dg-test-key');
			sinon.stub(fs, 'readFileSync').returns(Buffer.from('fake-wav'));

			for (const silenceText of ['...', '…', '. . .', '  ...  ', '.\n.']) {
				fakeClient.listen.prerecorded.transcribeFile.resolves(deepgramResponse(silenceText));
				await assert.rejects(
					() => service.process('/tmp/test.wav'),
					/No speech detected.*only silence/,
					`should reject silence text: ${JSON.stringify(silenceText)}`,
				);
			}
		});

		test('throws on whitespace-only transcript', async () => {
			secretStorage.get.resolves('dg-test-key');
			fakeClient.listen.prerecorded.transcribeFile.resolves(deepgramResponse('   \t  '));
			sinon.stub(fs, 'readFileSync').returns(Buffer.from('fake-wav'));

			await assert.rejects(
				() => service.process('/tmp/test.wav'),
				/No speech detected/
			);
		});

		test('wraps non-Error thrown values in descriptive message', async () => {
			secretStorage.get.resolves('dg-test-key');
			fakeClient.listen.prerecorded.transcribeFile.returns(Promise.reject('raw string error'));
			sinon.stub(fs, 'readFileSync').returns(Buffer.from('fake-wav'));

			await assert.rejects(
				() => service.process('/tmp/test.wav'),
				/Transcription failed: raw string error/
			);
		});

		test('passes glossary terms as plain keyterms to Deepgram', async () => {
			secretStorage.get.resolves('dg-test-key');
			fakeClient.listen.prerecorded.transcribeFile.resolves(deepgramResponse('Visual Studio Code is great'));
			sinon.stub(fs, 'readFileSync').returns(Buffer.from('fake-wav'));

			await service.process('/tmp/test.wav', ['Visual Studio Code', 'Kubernetes']);

			const [, options] = fakeClient.listen.prerecorded.transcribeFile.firstCall.args;
			assert.deepStrictEqual(options.keyterm, ['Visual Studio Code', 'Kubernetes']);
		});

		test('omits keyterm when glossary is empty', async () => {
			secretStorage.get.resolves('dg-test-key');
			fakeClient.listen.prerecorded.transcribeFile.resolves(deepgramResponse('Hello world'));
			sinon.stub(fs, 'readFileSync').returns(Buffer.from('fake-wav'));

			await service.process('/tmp/test.wav', []);

			const [, options] = fakeClient.listen.prerecorded.transcribeFile.firstCall.args;
			assert.strictEqual(options.keyterm, undefined);
		});

		test('omits keyterm when glossary is undefined', async () => {
			secretStorage.get.resolves('dg-test-key');
			fakeClient.listen.prerecorded.transcribeFile.resolves(deepgramResponse('Hello world'));
			sinon.stub(fs, 'readFileSync').returns(Buffer.from('fake-wav'));

			await service.process('/tmp/test.wav');

			const [, options] = fakeClient.listen.prerecorded.transcribeFile.firstCall.args;
			assert.strictEqual(options.keyterm, undefined);
		});

		test('truncates glossary when keyterm token limit would be exceeded', async () => {
			secretStorage.get.resolves('dg-test-key');
			fakeClient.listen.prerecorded.transcribeFile.resolves(deepgramResponse('Hello'));
			sinon.stub(fs, 'readFileSync').returns(Buffer.from('fake-wav'));

			// 200 terms like "term0" (5-7 chars → 2-3 tokens each). Budget 200 → truncation well below 200.
			const bigGlossary = Array.from({ length: 200 }, (_, i) => `term${i}`);
			await service.process('/tmp/test.wav', bigGlossary);

			const [, options] = fakeClient.listen.prerecorded.transcribeFile.firstCall.args;
			assert.ok(Array.isArray(options.keyterm));
			assert.ok(options.keyterm.length < 200, `Expected truncation, got ${options.keyterm.length} terms`);
			assert.ok(options.keyterm.length >= 40, `Expected at least 40 terms, got ${options.keyterm.length}`);
			// Plain terms: Nova-3 keyterm takes no weight suffix (VERBA-70)
			assert.deepStrictEqual(options.keyterm, bigGlossary.slice(0, options.keyterm.length));
		});

		test('returns detected language from Deepgram response', async () => {
			secretStorage.get.resolves('dg-test-key');
			fakeClient.listen.prerecorded.transcribeFile.resolves(deepgramResponse('Hallo Welt', 'de'));
			sinon.stub(fs, 'readFileSync').returns(Buffer.from('fake-wav'));

			const result = await service.process('/tmp/test.wav');

			assert.strictEqual(result.text, 'Hallo Welt');
			assert.strictEqual(result.detectedLanguage, 'de');
		});

		test('returns undefined language when Deepgram does not include detected_language', async () => {
			secretStorage.get.resolves('dg-test-key');
			fakeClient.listen.prerecorded.transcribeFile.resolves(deepgramResponse('Hello'));
			sinon.stub(fs, 'readFileSync').returns(Buffer.from('fake-wav'));

			const result = await service.process('/tmp/test.wav');

			assert.strictEqual(result.text, 'Hello');
			assert.strictEqual(result.detectedLanguage, undefined);
		});
	});

	suite('provider selection', () => {
		test('defaults to deepgram provider', () => {
			assert.strictEqual((service as any)._provider, 'deepgram');
		});

		test('setProvider to local changes the active provider', () => {
			service.setProvider('local');
			assert.strictEqual((service as any)._provider, 'local');
		});

		test('setProvider to deepgram works', () => {
			service.setProvider('local');
			service.setProvider('deepgram');
			assert.strictEqual((service as any)._provider, 'deepgram');
		});

		test('setProvider rejects invalid provider values', () => {
			assert.throws(
				() => service.setProvider('invalid' as any),
				/Invalid provider/
			);
		});

		test('setProvider rejects openai as invalid', () => {
			assert.throws(
				() => service.setProvider('openai' as any),
				/Invalid provider/
			);
		});
	});

	suite('block (invalid settings, VERBA-93)', () => {
		for (const provider of ['deepgram', 'local'] as const) {
			test(`every dictation fails with the reason and no backend runs (previously ${provider})`, async () => {
				const spawnStub = sinon.stub(child_process, 'spawn');
				service.setProvider(provider);
				service.setModelPath('/models/ggml-base.bin');
				service.block('Unknown model "bsae"');

				for (let i = 0; i < 2; i++) {
					await assert.rejects(service.process('/tmp/test.wav'), /Unknown model "bsae"/);
				}
				assert.throws(() => service.assertNotBlocked(), /Unknown model "bsae"/);
				assert.ok(fakeClient.listen.prerecorded.transcribeFile.notCalled);
				assert.ok(secretStorage.get.notCalled);
				assert.ok(promptApiKeyStub.notCalled);
				assert.ok(spawnStub.notCalled);
			});
		}

		test('a block set while the key prompt is open stops the upload', async () => {
			secretStorage.get.resolves(undefined);
			promptApiKeyStub.callsFake(async () => {
				service.block('Unknown model "bsae"');
				return 'dg-new-key';
			});
			const readFile = sinon.stub(fs, 'readFileSync').returns(Buffer.from('fake-wav'));

			await assert.rejects(service.process('/tmp/test.wav'), /Unknown model "bsae"/);
			assert.ok(promptApiKeyStub.calledOnce);
			assert.ok(fakeClient.listen.prerecorded.transcribeFile.notCalled);
			assert.ok(readFile.notCalled);
		});

		test('switching to local while the key prompt is open transcribes the same recording locally', async () => {
			secretStorage.get.resolves(undefined);
			promptApiKeyStub.callsFake(async () => {
				service.setProvider('local');
				return 'dg-new-key';
			});
			const readFile = sinon.stub(fs, 'readFileSync').returns(Buffer.from('fake-wav'));

			const local = sinon.stub((service as any).localProvider, 'transcribe').resolves({ text: 'lokal' });

			assert.strictEqual((await service.process('/tmp/test.wav', ['Verba'])).text, 'lokal');
			assert.ok(local.calledOnceWithExactly('/tmp/test.wav', ['Verba']));
			assert.ok(fakeClient.listen.prerecorded.transcribeFile.notCalled);
			assert.ok(readFile.notCalled);
		});

		test('a corrected setting works again without a new service', async () => {
			secretStorage.get.resolves('dg-test-key');
			fakeClient.listen.prerecorded.transcribeFile.resolves(deepgramResponse('Hello'));
			sinon.stub(fs, 'readFileSync').returns(Buffer.from('fake-wav'));
			service.block('Unknown transcription provider "lokal"');
			service.setProvider('deepgram');

			service.assertNotBlocked();
			assert.strictEqual((await service.process('/tmp/test.wav')).text, 'Hello');
		});
	});

	suite('streaming refusal (continuous dictation, VERBA-95)', () => {
		test('deepgram may stream', () => {
			assert.strictEqual(service.streamingRefusal(), undefined);
			service.assertStreamingAllowed();
		});

		test('local refuses with the reason and both alternatives, single dictation stays allowed', () => {
			service.setProvider('local');
			assert.throws(() => service.assertStreamingAllowed(), (err: Error) => {
				assert.strictEqual(err.name, 'TranscriptionSettingsError');
				assert.match(err.message, /streams audio to Deepgram.*single dictation.*"deepgram"/);
				return true;
			});
			service.assertNotBlocked();
		});

		test('invalid settings refuse with their own message', () => {
			service.setProvider('local');
			service.block('Unknown model "bsae"');
			assert.throws(() => service.assertStreamingAllowed(), /Unknown model "bsae"/);
		});

		test('switching back to deepgram allows streaming again', () => {
			service.setProvider('local');
			service.setProvider('deepgram');
			service.assertStreamingAllowed();
		});
	});

	suite('local transcription (whisper.cpp)', () => {
		let spawnStub: sinon.SinonStub;
		let findBinaryStub: sinon.SinonStub;
		let existsSyncStub: sinon.SinonStub;
		let originalPlatform: PropertyDescriptor;

		function setPlatform(value: NodeJS.Platform): void {
			Object.defineProperty(process, 'platform', { value, configurable: true });
		}

		/** Creates a fake child process that emits stdout/stderr and exits with the given code. */
		function fakeSpawn(stdout: string, stderr: string, exitCode: number | null, error?: Error, signal: string | null = null) {
			const { EventEmitter } = require('events');

			const proc = new EventEmitter();
			proc.stdout = new EventEmitter();
			proc.stderr = new EventEmitter();
			proc.kill = sinon.stub();

			// Emit data after event handlers are attached (next tick), then close on following tick
			process.nextTick(() => {
				if (stdout) { proc.stdout.emit('data', Buffer.from(stdout)); }
				if (stderr) { proc.stderr.emit('data', Buffer.from(stderr)); }
				// Delay close slightly so data handlers process first
				setImmediate(() => {
					if (error) {
						proc.emit('error', error);
					} else {
						proc.emit('close', exitCode, signal);
					}
				});
			});

			return proc;
		}

		setup(() => {
			service.setProvider('local');
			service.setModelPath('/models/ggml-base.bin');
			spawnStub = sinon.stub(child_process, 'spawn');
			findBinaryStub = sinon.stub((service as any).localProvider, 'findWhisperCpp').returns('/usr/bin/whisper-cli');
			existsSyncStub = sinon.stub(fs, 'existsSync');
			originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
			setPlatform('linux');
		});

		teardown(() => {
			Object.defineProperty(process, 'platform', originalPlatform);
		});

		test('calls whisper-cli with correct arguments', async () => {
			existsSyncStub.returns(true);
			spawnStub.callsFake(() => fakeSpawn('Hello from whisper.cpp', '', 0));

			const result = await service.process('/tmp/test.wav');

			assert.strictEqual(result.text, 'Hello from whisper.cpp');
			assert.strictEqual(result.detectedLanguage, undefined, 'local provider should not detect language');
			assert.ok(spawnStub.calledOnce);
			const [binary, args] = spawnStub.firstCall.args;
			assert.strictEqual(binary, '/usr/bin/whisper-cli', 'must spawn the resolved path, not a bare name');
			assert.ok(args.includes('-m'));
			assert.ok(args.includes('/models/ggml-base.bin'));
			assert.ok(args.includes('-f'));
			assert.ok(args.includes('/tmp/test.wav'));
			assert.ok(args.includes('-np'));
			assert.ok(args.includes('-l'));
			assert.ok(args.includes('auto'));
		});

		test('does not require Deepgram API key for local transcription', async () => {
			existsSyncStub.returns(true);
			spawnStub.callsFake(() => fakeSpawn('Offline transcript', '', 0));

			const result = await service.process('/tmp/test.wav');

			assert.strictEqual(result.text, 'Offline transcript');
			assert.ok(secretStorage.get.notCalled, 'should not access secret storage');
		});

		test('passes glossary terms as --prompt to whisper-cli', async () => {
			existsSyncStub.returns(true);
			spawnStub.callsFake(() => fakeSpawn('Visual Studio Code is great', '', 0));

			await service.process('/tmp/test.wav', ['Visual Studio Code', 'Kubernetes']);

			const args = spawnStub.firstCall.args[1] as string[];
			const promptIdx = args.indexOf('--prompt');
			assert.ok(promptIdx >= 0, 'should pass --prompt flag');
			assert.strictEqual(args[promptIdx + 1], 'Visual Studio Code, Kubernetes');
		});

		test('cuts a long glossary from the end, so the leading (important) terms reach whisper', async () => {
			existsSyncStub.returns(true);
			spawnStub.callsFake(() => fakeSpawn('Kubernetes', '', 0));
			const glossary = ['Kubernetes', ...Array.from({ length: 200 }, (_, i) => `Term${i}`)];

			await service.process('/tmp/test.wav', glossary);

			const args = spawnStub.firstCall.args[1] as string[];
			const prompt = args[args.indexOf('--prompt') + 1];
			assert.ok(prompt.length <= MAX_WHISPER_PROMPT_CHARS, `prompt has ${prompt.length} chars`);
			assert.ok(prompt.startsWith('Kubernetes, Term0, '));
			assert.ok(!prompt.includes('Term199'));
			assert.ok(!prompt.endsWith(','), 'cuts between whole terms');
		});

		test('omits --prompt when glossary is empty', async () => {
			existsSyncStub.returns(true);
			spawnStub.callsFake(() => fakeSpawn('Hello world', '', 0));

			await service.process('/tmp/test.wav', []);

			const args = spawnStub.firstCall.args[1] as string[];
			assert.ok(!args.includes('--prompt'), 'should not include --prompt');
		});

		test('throws when whisper-cli binary is not found', async () => {
			findBinaryStub.returns(null);

			for (const platform of ['darwin', 'linux', 'win32'] as const) {
				setPlatform(platform);
				await assert.rejects(
					() => service.process('/tmp/test.wav'),
					(err: Error) => err.message === `whisper-cli not found. ${getWhisperInstallHint(platform)}`,
				);
			}
			assert.match(getWhisperInstallHint('darwin'), /brew install whisper-cpp/);
			assert.match(getWhisperInstallHint('win32'), /scoop install whisper-cpp/);
			assert.doesNotMatch(getWhisperInstallHint('linux'), /brew|scoop/);
		});

		test('names the setting when the configured whisper-cli path is unusable', async () => {
			findBinaryStub.returns(null);
			service.setWhisperPath('/nope/whisper-cli');

			await assert.rejects(
				() => service.process('/tmp/test.wav'),
				/verba\.transcription\.whisperPath.*\/nope\/whisper-cli/
			);
		});

		test('on Windows runs in the model directory and passes only the file name', async () => {
			setPlatform('win32');
			service.setModelPath('C:\\Users\\Jürg\\models\\ggml-base.bin');
			existsSyncStub.returns(true);
			spawnStub.callsFake(() => fakeSpawn('Hallo', '', 0));

			await service.process('C:\\tmp\\test.wav', ['Überweisung', 'Kubernetes']);

			const [, args, options] = spawnStub.firstCall.args;
			assert.strictEqual(args[args.indexOf('-m') + 1], 'ggml-base.bin');
			assert.strictEqual(args[args.indexOf('-f') + 1], 'C:\\tmp\\test.wav');
			assert.strictEqual(options.cwd, 'C:\\Users\\Jürg\\models');
			assert.strictEqual(options.windowsHide, true);
			assert.strictEqual(args[args.indexOf('--prompt') + 1], 'Kubernetes', 'non-ASCII terms would arrive garbled');
		});

		test('keeps non-ASCII glossary terms and the full model path on Linux', async () => {
			existsSyncStub.returns(true);
			spawnStub.callsFake(() => fakeSpawn('Hallo', '', 0));

			await service.process('/tmp/test.wav', ['Überweisung', 'Kubernetes']);

			const [, args, options] = spawnStub.firstCall.args;
			assert.strictEqual(args[args.indexOf('-m') + 1], '/models/ggml-base.bin');
			assert.strictEqual(options.cwd, undefined);
			assert.strictEqual(args[args.indexOf('--prompt') + 1], 'Überweisung, Kubernetes');
		});

		test('explains a missing DLL on Windows', async () => {
			setPlatform('win32');
			existsSyncStub.returns(true);
			spawnStub.callsFake(() => fakeSpawn('', '', 0xC0000135));

			await assert.rejects(() => service.process('C:\\tmp\\test.wav'), /DLL is missing/);
		});

		test('throws when model file does not exist', async () => {
			existsSyncStub.returns(false);

			await assert.rejects(
				() => service.process('/tmp/test.wav'),
				/Whisper model not found/
			);
		});

		test('throws when no model path is configured', async () => {
			service.setModelPath('');
			existsSyncStub.returns(true);

			await assert.rejects(
				() => service.process('/tmp/test.wav'),
				/No whisper model configured/
			);
		});

		test('throws descriptive error when whisper-cli exits with non-zero code', async () => {
			existsSyncStub.returns(true);
			spawnStub.callsFake(() => fakeSpawn('', 'error: failed to load model', 1));

			await assert.rejects(
				() => service.process('/tmp/test.wav'),
				/Local transcription failed.*failed to load model/
			);
		});

		test('shows only the error line of a long whisper-cli output', async () => {
			existsSyncStub.returns(true);
			spawnStub.callsFake(() => fakeSpawn('', `error: input file not found\n${'usage\n'.repeat(500)}`, 2));

			await assert.rejects(() => service.process('/tmp/test.wav'), (err: Error) =>
				err.message === 'Local transcription failed (exit code 2): error: input file not found');
		});

		test('names the signal when whisper-cli is killed', async () => {
			existsSyncStub.returns(true);
			spawnStub.callsFake(() => fakeSpawn('', '', null, undefined, 'SIGILL'));

			await assert.rejects(() => service.process('/tmp/test.wav'), /signal SIGILL/);
		});

		test('reports an unreadable recording instead of "no speech" (whisper-cli exits 0)', async () => {
			existsSyncStub.returns(true);
			spawnStub.callsFake(() => fakeSpawn('', "error: failed to read audio file '/tmp/test.wav'", 0));

			await assert.rejects(() => service.process('/tmp/test.wav'), /failed to read audio file/);
		});

		test('throws when whisper-cli produces empty output', async () => {
			existsSyncStub.returns(true);
			spawnStub.callsFake(() => fakeSpawn('', '', 0));

			await assert.rejects(
				() => service.process('/tmp/test.wav'),
				/No speech detected/
			);
		});

		test('throws when whisper-cli process fails to start', async () => {
			existsSyncStub.returns(true);
			spawnStub.callsFake(() => fakeSpawn('', '', null, new Error('ENOENT')));

			await assert.rejects(
				() => service.process('/tmp/test.wav'),
				/Local transcription failed.*ENOENT/
			);
		});

		test('trims whitespace from whisper-cli output', async () => {
			existsSyncStub.returns(true);
			spawnStub.callsFake(() => fakeSpawn('  Hello world  \n', '', 0));

			const result = await service.process('/tmp/test.wav');
			assert.strictEqual(result.text, 'Hello world');
		});

		test('strips timestamp prefixes from whisper-cli output', async () => {
			existsSyncStub.returns(true);
			spawnStub.callsFake(() => fakeSpawn(
				'[00:00:00.000 --> 00:00:03.000]  Hello world\n[00:00:03.000 --> 00:00:05.000]  This is a test\n',
				'', 0,
			));

			const result = await service.process('/tmp/test.wav');
			assert.strictEqual(result.text, 'Hello world This is a test');
		});

		test('throws timeout error when transcription exceeds time limit', async () => {
			existsSyncStub.returns(true);
			// Simulate a process that is killed by the timeout (emits close with null exit code)
			// We stub spawnWhisper directly to simulate the timeout flag
			const spawnWhisperStub = sinon.stub((service as any).localProvider, 'spawnWhisper').resolves({
				stdout: '', stderr: '', exitCode: null, timedOut: true,
			});

			await assert.rejects(
				() => service.process('/tmp/test.wav'),
				/timed out.*Try a smaller model/
			);

			spawnWhisperStub.restore();
		});
	});

	suite('findWhisperCli()', () => {
		/** Runs the lookup on a fake machine where only `files` exist. */
		function find(platform: NodeJS.Platform, files: string[], opts: { path?: string; configured?: string } = {}) {
			return findWhisperCli({
				platform,
				homeDir: platform === 'win32' ? 'C:\\Users\\dev' : '/home/dev',
				pathValue: opts.path ?? '',
				configuredPath: opts.configured ?? '',
				isExecutable: p => files.includes(p),
			});
		}

		const wellKnown: [NodeJS.Platform, string][] = [
			['darwin', '/opt/homebrew/bin/whisper-cli'],
			['darwin', '/usr/local/bin/whisper-cli'],
			['linux', '/usr/bin/whisper-cli'],
			['linux', '/usr/local/bin/whisper-cli'],
			['linux', '/home/linuxbrew/.linuxbrew/bin/whisper-cli'],
			['win32', 'C:\\Users\\dev\\scoop\\shims\\whisper-cli.exe'],
		];
		for (const [platform, file] of wellKnown) {
			test(`finds ${file} on ${platform} without PATH`, () => {
				assert.strictEqual(find(platform, [file]), file);
			});
		}

		test('searches PATH in order on Linux', () => {
			const files = ['/opt/b/whisper-cli', '/opt/a/whisper-cli'];
			assert.strictEqual(find('linux', files, { path: '/bin:/opt/a:/opt/b' }), '/opt/a/whisper-cli');
		});

		test('searches PATH on Windows, with spaces, quotes and empty entries', () => {
			const file = 'D:\\Program Files\\whisper\\whisper-cli.exe';
			assert.strictEqual(
				find('win32', [file], { path: 'C:\\Windows;;"D:\\Program Files\\whisper"' }),
				file,
			);
		});

		test('needs the .exe on Windows', () => {
			assert.strictEqual(find('win32', ['C:\\w\\whisper-cli'], { path: 'C:\\w' }), null);
		});

		test('never looks in the current directory (relative or empty PATH entries)', () => {
			const everywhere = (p: string) => !p.includes('scoop') && !p.startsWith('/usr') && !p.startsWith('/home');
			for (const [platform, pathValue] of [['win32', '.;;bin'], ['linux', '.::bin']] as const) {
				assert.strictEqual(findWhisperCli({
					platform, homeDir: '/home/dev', pathValue, configuredPath: '', isExecutable: everywhere,
				}), null);
			}
		});

		test('prefers a well-known location over PATH on macOS', () => {
			const files = ['/opt/homebrew/bin/whisper-cli', '/opt/a/whisper-cli'];
			assert.strictEqual(find('darwin', files, { path: '/opt/a' }), '/opt/homebrew/bin/whisper-cli');
		});

		test("on Linux prefers the user's own build over the distribution's package", () => {
			const own = '/home/dev/.local/bin/whisper-cli';
			const files = ['/usr/bin/whisper-cli', '/usr/local/bin/whisper-cli', own];
			assert.strictEqual(find('linux', files, { path: '/home/dev/.local/bin:/usr/local/bin:/usr/bin' }), own);
			assert.strictEqual(find('linux', files), '/usr/local/bin/whisper-cli');
		});

		test('a configured path wins over an installed binary', () => {
			const files = ['/usr/bin/whisper-cli', '/opt/whisper/main'];
			assert.strictEqual(find('linux', files, { configured: ' /opt/whisper/main ' }), '/opt/whisper/main');
		});

		test('expands ~ in a configured path', () => {
			assert.strictEqual(
				find('linux', ['/home/dev/whisper/whisper-cli'], { configured: '~/whisper/whisper-cli' }),
				'/home/dev/whisper/whisper-cli',
			);
			assert.strictEqual(
				find('win32', ['C:\\Users\\dev\\w\\whisper-cli.exe'], { configured: '~\\w\\whisper-cli.exe' }),
				'C:\\Users\\dev\\w\\whisper-cli.exe',
			);
		});

		test('an unusable configured path never falls back to another binary', () => {
			for (const configured of ['/nope/whisper-cli', 'whisper-cli']) {
				assert.strictEqual(
					find('linux', ['/usr/bin/whisper-cli', 'whisper-cli'], { path: '/usr/bin', configured }),
					null,
				);
			}
		});

		test('returns null when whisper-cli is not installed', () => {
			for (const platform of ['darwin', 'linux', 'win32'] as const) {
				assert.strictEqual(find(platform, [], { path: '/usr/bin' }), null);
			}
		});
	});

	suite('LocalWhisperProvider on the real file system', () => {
		const originalPath = process.env.PATH;
		let dir: string;

		suiteSetup(function () {
			if (process.platform === 'win32') { this.skip(); }
		});
		setup(() => {
			dir = fs.mkdtempSync(path.join(os.tmpdir(), 'verba-whisper-'));
		});
		teardown(() => {
			process.env.PATH = originalPath;
			fs.rmSync(dir, { recursive: true, force: true });
		});

		test('accepts an executable file, rejects a directory and a non-executable file', () => {
			const provider = new LocalWhisperProvider();
			const binary = path.join(dir, 'whisper-cli');
			const find = (p: string) => { provider.setWhisperPath(p); return (provider as any).findWhisperCpp(); };

			fs.writeFileSync(binary, '#!/bin/sh\n', { mode: 0o644 });
			assert.strictEqual(find(dir), null);
			assert.strictEqual(find(binary), null);
			fs.chmodSync(binary, 0o755);
			assert.strictEqual(find(binary), binary);
		});

		test('uses the PATH and home directory of the process', () => {
			const provider = new LocalWhisperProvider();
			const binary = path.join(dir, 'whisper-cli');
			fs.writeFileSync(binary, '#!/bin/sh\n', { mode: 0o755 });
			// Hide a whisper-cli installed on this machine: well-known locations come first.
			const realAccess = fs.accessSync;
			sinon.stub(fs, 'accessSync').callsFake((p, mode) => {
				if (!String(p).startsWith(dir)) { throw new Error('ENOENT'); }
				realAccess(p, mode);
			});

			process.env.PATH = dir;
			assert.strictEqual((provider as any).findWhisperCpp(), binary);

			process.env.PATH = '';
			sinon.stub(os, 'homedir').returns(dir);
			provider.setWhisperPath('~/whisper-cli');
			assert.strictEqual((provider as any).findWhisperCpp(), binary);
		});
	});

	test('the whisperPath setting exists and a workspace cannot set it', () => {
		const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, '../../../package.json'), 'utf8'));
		const setting = manifest.contributes.configuration.properties['verba.transcription.whisperPath'];
		assert.strictEqual(setting.scope, 'machine', 'it names a program that Verba runs');
		assert.strictEqual(setting.default, '');
	});
});
