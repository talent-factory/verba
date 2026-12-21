import * as assert from 'assert';
import * as sinon from 'sinon';

import {
	DeepgramProvider,
	INVALID_DEEPGRAM_API_KEY_MESSAGE,
	truncateKeyterms,
	estimateKeytermTokens,
	KEYTERM_TOKEN_BUDGET,
	DEEPGRAM_KEYTERM_TOKEN_LIMIT,
	resolveApiKey,
	API_KEY_STORAGE_KEY,
} from '../../deepgramProvider';

// Fake SecretStore matching the SecretStore interface in adapters.ts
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

suite('truncateKeyterms', () => {
	test('formats each term with a :2 boost weight', () => {
		const result = truncateKeyterms(['foo', 'bar']);
		assert.deepStrictEqual(result, ['foo:2', 'bar:2']);
	});

	test('returns an empty array for an empty glossary', () => {
		assert.deepStrictEqual(truncateKeyterms([]), []);
	});

	test('keeps every term when the estimated token budget is exactly met', () => {
		// Each 6-letter term goes out as "aaaaaa:2": 5 + ceil(7 * 0.8) + 1 = 12 tokens.
		// 40 terms * 12 = 480 === budget; a 41st would make 492.
		const terms = Array.from({ length: 41 }, (_, i) => letters(i, 6));
		const result = truncateKeyterms(terms);
		assert.deepStrictEqual(result, terms.slice(0, 40).map(sent));
	});

	test('the first term that does not fit ends the list, shorter ones after it are not sent', () => {
		// 39 * 12 = 468 tokens; the 40-letter term (39) does not fit, 'ab' (9) would.
		const fillers = Array.from({ length: 39 }, (_, i) => letters(i, 6));
		const result = truncateKeyterms([...fillers, 'x'.repeat(40), 'ab']);
		assert.deepStrictEqual(result, fillers.map(sent));
	});

	test('drops terms once the estimated token budget would be exceeded', () => {
		const terms = Array.from({ length: 150 }, (_, i) => `term${i}`);
		const result = truncateKeyterms(terms);
		assert.ok(result.length < terms.length);
	});

	test('keeps a single term exactly at the budget boundary', () => {
		// 591 letters + ":2" → 5 + ceil(592 * 0.8) + 1 = 480; one letter more → 481.
		const term = 'x'.repeat(591);
		assert.strictEqual(estimateKeytermTokens(sent(term)), KEYTERM_TOKEN_BUDGET);
		assert.deepStrictEqual(truncateKeyterms([term]), [sent(term)]);
	});

	test('drops a single term whose own estimated cost alone exceeds the budget', () => {
		const term = 'x'.repeat(592);
		assert.strictEqual(estimateKeytermTokens(sent(term)), KEYTERM_TOKEN_BUDGET + 1);
		assert.deepStrictEqual(truncateKeyterms([term]), []);
	});

	test('budget stays below Deepgram\'s documented limit of 500 tokens', () => {
		assert.strictEqual(DEEPGRAM_KEYTERM_TOKEN_LIMIT, 500);
		assert.ok(KEYTERM_TOKEN_BUDGET < DEEPGRAM_KEYTERM_TOKEN_LIMIT);
	});

	// Measured maxima against the live API (Nova-3, language=multi, VERBA-76):
	// the most distinct terms of each shape that Deepgram still accepted.
	// Measured without the ":2" suffix this release appends; the suffix only adds
	// tokens and is part of the estimate.
	// The truncated list must stay below what was measured to pass. The terms
	// only match the measured shapes in length and character class, which is
	// all the estimate looks at; they check the estimate, not Deepgram's tokenizer.
	const measured: { name: string; make: (i: number) => string; max: number }[] = [
		{ name: '3 letters', make: (i) => letters(i, 3), max: 75 },
		{ name: '5 letters', make: (i) => letters(i, 5), max: 62 },
		{ name: '10 letters', make: (i) => letters(i, 10), max: 44 },
		{ name: '20 letters', make: (i) => letters(i, 20), max: 27 },
		{ name: '40 letters', make: (i) => letters(i, 40), max: 15 },
		{ name: '10 uppercase letters', make: (i) => letters(i, 10).toUpperCase(), max: 47 },
		{ name: '40 uppercase letters', make: (i) => letters(i, 40).toUpperCase(), max: 17 },
		{ name: 'SCREAMING_SNAKE of 40', make: (i) => `${letters(i, 8)}_${'q'.repeat(9)}_${'q'.repeat(10)}_${'q'.repeat(10)}`.toUpperCase(), max: 16 },
		{ name: '10 digits', make: (i) => String(1_000_000_000 + i), max: 55 },
		{ name: '40 digits', make: (i) => `${'1'.repeat(30)}${String(1_000_000_000 + i)}`, max: 23 },
		{ name: 'punctuation (1 letter + 8)', make: (i) => `${letters(i, 1)}.-/@+_#:`, max: 39 },
		{ name: 'punctuation (1 letter + 30)', make: (i) => `${letters(i, 1)}${'.-/@+_#:~!'.repeat(3)}`, max: 15 },
		{ name: 'emoji (2 letters + 4 bytes)', make: (i) => `${letters(i, 2)}😀`, max: 52 },
		{ name: 'umlauts (7 letters + 3 umlauts)', make: (i) => `äöü${letters(i, 7)}`, max: 44 },
	];
	for (const { name, make, max } of measured) {
		test(`never sends more terms than Deepgram accepted: ${name}`, () => {
			const terms = Array.from({ length: 200 }, (_, i) => make(i));
			const result = truncateKeyterms(terms);
			assert.strictEqual(new Set(result).size, result.length, 'terms must be distinct (Deepgram dedupes)');
			assert.ok(result.length > 0);
			assert.ok(result.length < max, `${result.length} terms sent, ${max} measured to pass`);
		});
	}

	test('a glossary of 100 short acronyms no longer exceeds the limit (VERBA-76)', () => {
		// The old estimate (ceil(length / 3), budget 200) sent all of these; Deepgram
		// answered 400 "Keyterm limit exceeded" and the whole dictation failed.
		const acronyms = Array.from({ length: 100 }, (_, i) => letters(i, 3).toUpperCase());
		const result = truncateKeyterms(acronyms);
		assert.ok(result.length < 75, `${result.length} terms sent, at most 75 three-letter terms fit`);
	});
});

suite('estimateKeytermTokens', () => {
	test('5 per term, 0.8 per ASCII letter or digit, rounded up', () => {
		assert.strictEqual(estimateKeytermTokens('a'), 6);
		assert.strictEqual(estimateKeytermTokens('Verba'), 9);
		assert.strictEqual(estimateKeytermTokens('Kubernetes'), 13);
		assert.strictEqual(estimateKeytermTokens('1000000000'), 13);
	});

	test('punctuation and spaces cost one token per byte', () => {
		assert.strictEqual(estimateKeytermTokens('Nova-3'), 5 + 4 + 1);
		assert.strictEqual(estimateKeytermTokens('@verba/core'), 5 + 8 + 2);
		assert.strictEqual(estimateKeytermTokens('Claude Code'), 5 + 8 + 1);
	});

	test('non-ASCII text costs one token per UTF-8 byte', () => {
		assert.strictEqual(estimateKeytermTokens('ä'), 5 + 2);
		assert.strictEqual(estimateKeytermTokens('漢'), 5 + 3);
		assert.strictEqual(estimateKeytermTokens('😀'), 5 + 4);
	});
});

/** A glossary term as `truncateKeyterms` formats it for Deepgram. */
function sent(term: string): string {
	return `${term}:2`;
}

/**
 * A distinct lowercase string for each index, padded with 'q' to at least the
 * given length (longer when the index needs more letters).
 */
function letters(index: number, length: number): string {
	const alphabet = 'abcdefghijklmnopqrstuvwxyz';
	let out = '';
	let n = index + 1;
	while (n > 0) {
		out = alphabet[(n - 1) % 26] + out;
		n = Math.floor((n - 1) / 26);
	}
	return out.padStart(length, 'q');
}

suite('resolveApiKey', () => {
	test('returns the stored key without prompting', async () => {
		const secretStorage = createFakeSecretStorage();
		secretStorage.get.resolves('stored-key');
		const prompt = sinon.stub().resolves('prompted-key');

		const key = await resolveApiKey(secretStorage, prompt);

		assert.strictEqual(key, 'stored-key');
		assert.strictEqual(prompt.called, false);
		assert.strictEqual(secretStorage.get.firstCall.args[0], API_KEY_STORAGE_KEY);
	});

	test('prompts and persists the key when none is stored', async () => {
		const secretStorage = createFakeSecretStorage();
		secretStorage.get.resolves(undefined);
		const prompt = sinon.stub().resolves('new-key');

		const key = await resolveApiKey(secretStorage, prompt);

		assert.strictEqual(key, 'new-key');
		assert.strictEqual(secretStorage.store.calledOnceWith(API_KEY_STORAGE_KEY, 'new-key'), true);
	});

	test('throws when the prompt is cancelled', async () => {
		const secretStorage = createFakeSecretStorage();
		secretStorage.get.resolves(undefined);
		const prompt = sinon.stub().resolves(undefined);

		await assert.rejects(
			() => resolveApiKey(secretStorage, prompt),
			/Deepgram API key required for transcription\./
		);
		assert.strictEqual(secretStorage.store.called, false);
	});

	test('honors a custom storage key', async () => {
		const secretStorage = createFakeSecretStorage();
		secretStorage.get.resolves(undefined);
		const prompt = sinon.stub().resolves('custom-key');

		await resolveApiKey(secretStorage, prompt, 'custom.storage.key');

		assert.strictEqual(secretStorage.get.firstCall.args[0], 'custom.storage.key');
		assert.strictEqual(secretStorage.store.firstCall.args[0], 'custom.storage.key');
	});
});

suite('DeepgramProvider.transcribe', () => {
	function makeProvider(): {
		provider: DeepgramProvider;
		secretStorage: ReturnType<typeof createFakeSecretStorage>;
		transcribeFile: sinon.SinonStub;
	} {
		const secretStorage = createFakeSecretStorage();
		secretStorage.get.resolves('sk-deepgram');
		const readAudioFile = sinon.stub().resolves(new Uint8Array([1, 2, 3]));
		const provider = new DeepgramProvider(secretStorage as any, readAudioFile as any, sinon.stub());
		const transcribeFile = sinon.stub();
		// Inject the Deepgram SDK client so getClient() never touches @deepgram/sdk.
		(provider as any)._client = { listen: { prerecorded: { transcribeFile } } };
		return { provider, secretStorage, transcribeFile };
	}

	function okResponse(transcript: string, detectedLanguage?: string) {
		return {
			result: { results: { channels: [{ alternatives: [{ transcript }], detected_language: detectedLanguage }] } },
		};
	}

	test('returns the transcript and detected language on success (auto → multi)', async () => {
		const { provider, transcribeFile } = makeProvider();
		transcribeFile.resolves(okResponse('hello world', 'en'));

		const result = await provider.transcribe('audio.wav');

		assert.deepStrictEqual(result, { text: 'hello world', detectedLanguage: 'en' });
		const options = transcribeFile.firstCall.args[1];
		assert.strictEqual(options.language, 'multi');
		assert.strictEqual(options.detect_language, true);
	});

	test('uses a fixed language and omits detect_language when set', async () => {
		const { provider, transcribeFile } = makeProvider();
		provider.setLanguage('de');
		transcribeFile.resolves(okResponse('hallo', undefined));

		const result = await provider.transcribe('audio.wav');

		assert.strictEqual(result.text, 'hallo');
		const options = transcribeFile.firstCall.args[1];
		assert.strictEqual(options.language, 'de');
		assert.strictEqual(options.detect_language, undefined);
	});

	test('passes truncated glossary terms as keyterms', async () => {
		const { provider, transcribeFile } = makeProvider();
		transcribeFile.resolves(okResponse('hi', 'en'));

		await provider.transcribe('audio.wav', ['foo', 'bar']);

		assert.deepStrictEqual(transcribeFile.firstCall.args[1].keyterm, ['foo:2', 'bar:2']);
	});

	test('clears the key and throws a recovery message on 401', async () => {
		const { provider, secretStorage, transcribeFile } = makeProvider();
		const err: any = new Error('unauthorized');
		err.status = 401;
		transcribeFile.rejects(err);

		await assert.rejects(() => provider.transcribe('audio.wav'), /Invalid Deepgram API key/);
		assert.strictEqual(secretStorage.delete.calledOnceWith(API_KEY_STORAGE_KEY), true);
	});

	test('a 401 does not delete a key that was replaced while the request ran (VERBA-64)', async () => {
		const { provider, secretStorage, transcribeFile } = makeProvider();
		secretStorage.get.onFirstCall().resolves('old-key');
		secretStorage.get.resolves('new-key');
		const err: any = new Error('unauthorized');
		err.status = 401;
		transcribeFile.rejects(err);

		await assert.rejects(() => provider.transcribe('audio.wav'), /new key has been saved since/);
		assert.strictEqual(secretStorage.delete.called, false);
	});

	test('wraps a generic SDK error', async () => {
		const { provider, transcribeFile } = makeProvider();
		transcribeFile.rejects(new Error('network boom'));

		await assert.rejects(() => provider.transcribe('audio.wav'), /Transcription failed: network boom/);
	});

	test('throws when the response carries an error union', async () => {
		const { provider, transcribeFile } = makeProvider();
		transcribeFile.resolves({ error: { message: 'bad request' } });

		await assert.rejects(() => provider.transcribe('audio.wav'), /Transcription failed: bad request/);
	});

	test('throws when the response has no result', async () => {
		const { provider, transcribeFile } = makeProvider();
		transcribeFile.resolves({});

		await assert.rejects(() => provider.transcribe('audio.wav'), /Deepgram returned no result/);
	});

	test('propagates the no-speech error for an empty transcript', async () => {
		const { provider, transcribeFile } = makeProvider();
		transcribeFile.resolves(okResponse('', 'en'));

		await assert.rejects(() => provider.transcribe('audio.wav'), /No speech detected/);
	});
});

// VERBA-60: the AudioBytesReader contract allows a plain Uint8Array, but
// @deepgram/sdk accepts a file source only if Buffer.isBuffer() holds.
suite('DeepgramProvider audio source normalization (VERBA-60)', () => {
	function providerReading(bytes: Uint8Array): { provider: DeepgramProvider; transcribeFile: sinon.SinonStub } {
		const secretStorage = createFakeSecretStorage();
		secretStorage.get.resolves('sk-deepgram');
		const provider = new DeepgramProvider(secretStorage as any, async () => bytes, sinon.stub());
		const transcribeFile = sinon.stub().resolves({
			result: { results: { channels: [{ alternatives: [{ transcript: 'ok' }], detected_language: 'en' }] } },
		});
		(provider as any)._client = { listen: { prerecorded: { transcribeFile } } };
		return { provider, transcribeFile };
	}

	test('wraps a plain Uint8Array as a Buffer with the same bytes', async () => {
		const { provider, transcribeFile } = providerReading(new Uint8Array([1, 2, 3]));

		await provider.transcribe('audio.wav');

		const sent = transcribeFile.firstCall.args[0];
		assert.ok(Buffer.isBuffer(sent), 'the SDK must receive a Buffer');
		assert.deepStrictEqual([...sent], [1, 2, 3]);
	});

	test('keeps the view window of a Uint8Array with an offset into a larger buffer', async () => {
		const backing = new Uint8Array([9, 9, 4, 5, 6, 9]);
		const { provider, transcribeFile } = providerReading(backing.subarray(2, 5));

		await provider.transcribe('audio.wav');

		const sent = transcribeFile.firstCall.args[0];
		assert.ok(Buffer.isBuffer(sent));
		assert.deepStrictEqual([...sent], [4, 5, 6]);
		assert.strictEqual(sent.byteLength, 3);
	});

	test('passes a Buffer through unchanged', async () => {
		const buffer = Buffer.from([7, 8]);
		const { provider, transcribeFile } = providerReading(buffer);

		await provider.transcribe('audio.wav');

		assert.strictEqual(transcribeFile.firstCall.args[0], buffer);
	});

	test('the real @deepgram/sdk accepts a plain Uint8Array end to end', async () => {
		const secretStorage = createFakeSecretStorage();
		secretStorage.get.resolves('sk-deepgram');
		const audio = new Uint8Array([1, 2, 3, 4, 5]);
		// No injected client: getClient() builds a real SDK client.
		const provider = new DeepgramProvider(secretStorage as any, async () => audio, sinon.stub());
		const sentBodies: number[][] = [];
		const fetchStub = sinon.stub(globalThis, 'fetch').callsFake(async (_input: any, init?: RequestInit) => {
			const body = init?.body;
			sentBodies.push(ArrayBuffer.isView(body) ? [...new Uint8Array(body.buffer, body.byteOffset, body.byteLength)] : []);
			return new Response(
				JSON.stringify({
					metadata: { request_id: 'fake' },
					results: { channels: [{ alternatives: [{ transcript: 'hello sdk' }], detected_language: 'en' }] },
				}),
				{ status: 200, headers: { 'content-type': 'application/json' } },
			);
		});
		try {
			const result = await provider.transcribe('audio.wav');
			assert.strictEqual(result.text, 'hello sdk');
			assert.deepStrictEqual(sentBodies, [[1, 2, 3, 4, 5]]);
		} finally {
			fetchStub.restore();
		}
	});
});
