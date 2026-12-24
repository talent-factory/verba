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
	detectedLanguageOf,
	majorityLanguage,
	mixesLanguages,
	DEEPGRAM_MULTI_BATCH_VERSION,
	API_KEY_STORAGE_KEY,
	isVersionRejection,
	isKeytermLimitError,
	fallbackKeyterms,
	estimateKeytermTokensConservative,
	DEEPGRAM_KEYTERM_LIMIT_MARKER,
	KEYTERM_LIMIT_MESSAGE,
} from '../../deepgramProvider';
import { cleanupLanguageContext } from '../../transcription';

// Measured against the live API (Nova-3, language=multi, VERBA-82): the
// first 49 terms of this repository's .verba-glossary.json (in this order)
// were accepted, the first 50 were not.
const REPO_GLOSSARY_PREFIX = [
	'acquireVsCodeApi', 'ActionQuickPickItem', 'activate', 'AggregatedModel', 'aggregateRecords', 'anthropic-ai/sdk',
	'API Keys', 'applyExpansions', 'applyGlossary', 'applyTranscriptionProvider', 'Architecture', 'Branching',
	'Bring Your Own Key', 'Bring-Your-Own-Key', 'buildActionItems', 'buildCostOverviewHtml', 'buildHistoryItems', 'buildModelCard',
	'buildUsageDetails', 'chunkFileContent', 'Claude Code Integration', 'Claude Code Prompt', 'cleanupFile', 'CleanupService',
	'clearLastDictation', 'Completed', 'computeEndPosition', 'computeInsertedRanges', 'Configuration', 'Configuration files',
	'ContextProvider', 'continue', 'Continuous Transcription', 'ContinuousRecorder', 'Contributing', 'Conventions',
	'cosineSimilarity', 'CostOverviewPanel', 'CostTracker', 'Course Correction', 'Cross-Platform Audio Recording', 'Custom Templates',
	'deactivate', 'deepgram/sdk', 'detectWindowsAudioDevice', 'detectWindowsAudioDevicePowerShell', 'Developer-Specific Prompt Templates', 'Development',
	'Dictation in Editor and Terminal', 'DictationPipeline', 'DictationRecord', 'EditorDictationRecord', 'EmbeddingService', 'esbuild',
	'escapeHtml', 'executeUndo', 'Expansion', 'Features', 'FfmpegRecorder', 'filterTerms',
];
const REPO_GLOSSARY_MEASURED_MAX = 49;

// 102 common acronyms; the first 78 were accepted (VERBA-82).
const ACRONYMS = [
	'AWS', 'JWT', 'K8s', 'API', 'SDK', 'CLI',
	'REST', 'JSON', 'YAML', 'HTTP', 'HTTPS', 'OAuth',
	'SSO', 'SAML', 'LDAP', 'DNS', 'TCP', 'UDP',
	'CI', 'CD', 'PR', 'MR', 'VPC', 'IAM',
	'S3', 'EC2', 'RDS', 'GCP', 'GKE', 'AKS',
	'SQL', 'NoSQL', 'ORM', 'CRUD', 'TLS', 'SSL',
	'SSH', 'VPN', 'CDN', 'CSS', 'HTML', 'DOM',
	'XML', 'gRPC', 'GraphQL', 'WASM', 'JVM', 'JDK',
	'JRE', 'NPM', 'PNPM', 'Vite', 'ESM', 'CJS',
	'TTL', 'LRU', 'FIFO', 'GPU', 'CPU', 'RAM',
	'SSD', 'NVMe', 'USB', 'BLE', 'NFC', 'IoT',
	'MQTT', 'AMQP', 'SMTP', 'IMAP', 'POP3', 'FTP',
	'SFTP', 'SCP', 'RBAC', 'ABAC', 'MFA', 'TOTP',
	'OTP', 'PKI', 'CSR', 'CRL', 'OCSP', 'HSM',
	'KMS', 'SIEM', 'SOC', 'NOC', 'SLA', 'SLO',
	'SLI', 'KPI', 'OKR', 'MVP', 'POC', 'UAT',
	'QA', 'E2E', 'TDD', 'BDD', 'DDD', 'CQRS',
];
const ACRONYMS_MEASURED_MAX = 78;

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
	test('passes terms without a weight suffix (Nova-3 keyterm takes none, VERBA-70)', () => {
		const result = truncateKeyterms(['foo', 'bar']);
		assert.deepStrictEqual(result, ['foo', 'bar']);
	});

	test('keeps the given order, so terms listed first survive truncation (VERBA-70)', () => {
		const terms = ['Important', ...Array.from({ length: 150 }, (_, i) => `term${i}`)];
		const result = truncateKeyterms(terms);
		assert.strictEqual(result[0], 'Important');
		assert.ok(result.length < terms.length);
		assert.deepStrictEqual(result, terms.slice(0, result.length));
	});

	test('returns an empty array for an empty glossary', () => {
		assert.deepStrictEqual(truncateKeyterms([]), []);
	});

	test('keeps every term when the estimated token budget is exactly met', () => {
		// Each 6-letter term is estimated at 5 + ceil(6 * 0.4) = 8 tokens.
		// 60 terms * 8 = 480 === budget; a 61st would make 488.
		const terms = Array.from({ length: 61 }, (_, i) => letters(i, 6));
		const result = truncateKeyterms(terms);
		assert.deepStrictEqual(result, terms.slice(0, 60));
	});

	test('the first term that does not fit ends the list, shorter ones after it are not sent', () => {
		// 59 * 8 = 472 tokens; the 40-letter term (21) does not fit, 'ab' (6) would.
		const fillers = Array.from({ length: 59 }, (_, i) => letters(i, 6));
		const result = truncateKeyterms([...fillers, 'x'.repeat(40), 'ab']);
		assert.deepStrictEqual(result, fillers);
	});

	test('drops terms once the estimated token budget would be exceeded', () => {
		const terms = Array.from({ length: 150 }, (_, i) => `term${i}`);
		const result = truncateKeyterms(terms);
		assert.ok(result.length < terms.length);
	});

	test('keeps a single term exactly at the budget boundary', () => {
		// 1187 letters → 5 + ceil(474.8) = 480, 1188 → 5 + ceil(475.2) = 481.
		const term = 'x'.repeat(1187);
		assert.strictEqual(estimateKeytermTokens(term), KEYTERM_TOKEN_BUDGET);
		assert.deepStrictEqual(truncateKeyterms([term]), [term]);
	});

	test('drops a single term whose own estimated cost alone exceeds the budget', () => {
		const term = 'x'.repeat(1188);
		assert.strictEqual(estimateKeytermTokens(term), KEYTERM_TOKEN_BUDGET + 1);
		assert.deepStrictEqual(truncateKeyterms([term]), []);
	});

	test('budget stays below Deepgram\'s documented limit of 500 tokens', () => {
		assert.strictEqual(DEEPGRAM_KEYTERM_TOKEN_LIMIT, 500);
		assert.ok(KEYTERM_TOKEN_BUDGET < DEEPGRAM_KEYTERM_TOKEN_LIMIT);
	});

	test('sends far more of a real glossary than the conservative estimate, below what Deepgram accepted (VERBA-82)', () => {
		const result = truncateKeyterms(REPO_GLOSSARY_PREFIX);
		const conservative = fallbackKeyterms(result);
		assert.ok(result.length < REPO_GLOSSARY_MEASURED_MAX, `${result.length} terms sent, ${REPO_GLOSSARY_MEASURED_MAX} measured to pass`);
		assert.ok(result.length >= 40, `${result.length} terms sent, expected at least 40`);
		assert.ok(conservative.length <= 26, `${conservative.length} terms in the conservative list`);
	});

	test('stays below what Deepgram accepted for real acronyms (VERBA-82)', () => {
		const result = truncateKeyterms(ACRONYMS);
		assert.ok(result.length < ACRONYMS_MEASURED_MAX, `${result.length} terms sent, ${ACRONYMS_MEASURED_MAX} measured to pass`);
	});
});

suite('fallbackKeyterms (VERBA-82)', () => {
	// Measured maxima against the live API (Nova-3, language=multi, VERBA-76):
	// the most distinct terms of each shape that Deepgram still accepted. The
	// loose estimate may send more of these random shapes (Deepgram then rejects
	// the list); the retry list must stay below what was measured to pass. The
	// terms only match the measured shapes in length and character class, which
	// is all the estimates look at; they check the estimates, not Deepgram's tokenizer.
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
		test(`the retry never sends more terms than Deepgram accepted: ${name}`, () => {
			const terms = Array.from({ length: 200 }, (_, i) => make(i));
			const primary = truncateKeyterms(terms);
			const result = fallbackKeyterms(primary);
			assert.strictEqual(new Set(result).size, result.length, 'terms must be distinct (Deepgram dedupes)');
			assert.ok(result.length > 0);
			assert.ok(result.length < primary.length, 'the retry must send fewer terms');
			assert.ok(result.length < max, `${result.length} terms sent, ${max} measured to pass`);
		});
	}

	test('a glossary of 100 short acronyms stays below the limit on the retry (VERBA-76)', () => {
		// The VERBA-76 estimate (ceil(length / 3), budget 200) sent all of these;
		// Deepgram answered 400 "Keyterm limit exceeded".
		const acronyms = Array.from({ length: 100 }, (_, i) => letters(i, 3).toUpperCase());
		const result = fallbackKeyterms(truncateKeyterms(acronyms));
		assert.ok(result.length < 75, `${result.length} terms sent, at most 75 three-letter terms fit`);
	});

	test('is a prefix of the list, so the most important terms stay', () => {
		const primary = truncateKeyterms(Array.from({ length: 200 }, (_, i) => letters(i, 10)));
		const result = fallbackKeyterms(primary);
		assert.deepStrictEqual(result, primary.slice(0, result.length));
	});

	test('halves a list the conservative estimate would keep whole', () => {
		assert.deepStrictEqual(fallbackKeyterms(['a', 'b', 'c', 'd', 'e']), ['a', 'b']);
		assert.deepStrictEqual(fallbackKeyterms(['Verba']), []);
		assert.deepStrictEqual(fallbackKeyterms([]), []);
	});
});

suite('estimateKeytermTokens', () => {
	test('5 per term, 0.4 per ASCII letter or digit, rounded up', () => {
		assert.strictEqual(estimateKeytermTokens('a'), 6);
		assert.strictEqual(estimateKeytermTokens('Verba'), 7);
		assert.strictEqual(estimateKeytermTokens('Kubernetes'), 9);
		assert.strictEqual(estimateKeytermTokens('1000000000'), 9);
	});

	test('punctuation and spaces cost one token per byte', () => {
		assert.strictEqual(estimateKeytermTokens('Nova-3'), 5 + 2 + 1);
		assert.strictEqual(estimateKeytermTokens('@verba/core'), 5 + 4 + 2);
		assert.strictEqual(estimateKeytermTokens('Claude Code'), 5 + 4 + 1);
	});

	test('non-ASCII text costs one token per UTF-8 byte', () => {
		assert.strictEqual(estimateKeytermTokens('ä'), 5 + 2);
		assert.strictEqual(estimateKeytermTokens('漢'), 5 + 3);
		assert.strictEqual(estimateKeytermTokens('😀'), 5 + 4);
	});
});

suite('keyterm budget by language (VERBA-83)', () => {
	// Measured maxima against the live API (Nova-3, 2026-12-22, pre-recorded;
	// spot checks on the streaming API with de and en gave the same numbers): the longest prefix
	// Deepgram still accepted.
	const measured: Record<string, { repo: number; retry: Record<string, number> }> = {
		de: { repo: 69, retry: { l10: 59, l20: 30, l40: 17, d40: 14 } },
		en: { repo: 81, retry: { l10: 61, l20: 32, l40: 17, d40: 23 } },
		fr: { repo: 69, retry: { l10: 59, l20: 30, l40: 16, d40: 19 } },
		es: { repo: 66, retry: { l10: 58, l20: 30, l40: 16, d40: 12 } },
	};
	const shapes: Record<string, (i: number) => string> = {
		l10: (i) => letters(i, 10),
		l20: (i) => letters(i, 20),
		l40: (i) => letters(i, 40),
		d40: (i) => `${'1'.repeat(30)}${String(1_000_000_000 + i)}`,
	};

	for (const [language, { repo, retry }] of Object.entries(measured)) {
		test(`${language}: more real glossary terms than with multi, below what Deepgram accepted`, () => {
			const sent = truncateKeyterms(REPO_GLOSSARY_PREFIX, language).length;
			assert.ok(sent > truncateKeyterms(REPO_GLOSSARY_PREFIX, 'multi').length, `${sent} terms sent`);
			assert.ok(sent < repo, `${sent} terms sent, ${repo} measured to pass`);
		});

		test(`${language}: all 102 acronyms are sent (Deepgram accepted all)`, () => {
			assert.deepStrictEqual(truncateKeyterms(ACRONYMS, language), ACRONYMS);
		});

		for (const [shape, max] of Object.entries(retry)) {
			test(`${language}: the retry list stays within what Deepgram accepted: ${shape}`, () => {
				const primary = truncateKeyterms(Array.from({ length: 200 }, (_, i) => shapes[shape](i)), language);
				const result = fallbackKeyterms(primary);
				assert.ok(result.length > 0 && result.length < primary.length);
				assert.ok(result.length <= max, `${result.length} terms sent, ${max} measured to pass`);
			});
		}
	}

	test('the retry list keeps the conservative estimate', () => {
		const primary = truncateKeyterms(Array.from({ length: 200 }, (_, i) => letters(i, 10)), 'de');
		assert.strictEqual(primary.length, 68);
		assert.strictEqual(fallbackKeyterms(primary).length, 36); // 480 / (5 + 8)
	});

	test('2 per term, 0.45 per ASCII letter or digit, 1 per other byte', () => {
		assert.strictEqual(estimateKeytermTokens('Verba', 'de'), 2 + 3);
		assert.strictEqual(estimateKeytermTokens('Kubernetes', 'en'), 2 + 5);
		assert.strictEqual(estimateKeytermTokens('Nova-3', 'de'), 2 + 3 + 1);
		assert.strictEqual(estimateKeytermTokens('ä', 'fr'), 2 + 2);
	});

	test('a region does not matter', () => {
		for (const [region, base] of [['de-CH', 'de'], ['en-US', 'en'], ['en-GB', 'en']]) {
			assert.strictEqual(estimateKeytermTokens('Kubernetes', region), estimateKeytermTokens('Kubernetes', base));
		}
	});

	test('multi, auto, unmeasured and missing languages keep the multi estimate', () => {
		for (const language of ['multi', 'auto', 'ja', 'den', '', undefined]) {
			assert.strictEqual(estimateKeytermTokens('Kubernetes', language), 5 + 4, String(language));
		}
	});
});

suite('estimateKeytermTokensConservative', () => {
	test('5 per term, 0.8 per ASCII letter or digit, rounded up', () => {
		assert.strictEqual(estimateKeytermTokensConservative('a'), 6);
		assert.strictEqual(estimateKeytermTokensConservative('Verba'), 9);
		assert.strictEqual(estimateKeytermTokensConservative('Kubernetes'), 13);
		assert.strictEqual(estimateKeytermTokensConservative('1000000000'), 13);
	});

	test('punctuation and non-ASCII text cost one token per byte', () => {
		assert.strictEqual(estimateKeytermTokensConservative('Nova-3'), 5 + 4 + 1);
		assert.strictEqual(estimateKeytermTokensConservative('@verba/core'), 5 + 8 + 2);
		assert.strictEqual(estimateKeytermTokensConservative('😀'), 5 + 4);
	});

	test('is never below the loose estimate', () => {
		for (const term of ['a', 'Verba', 'Nova-3', 'äöü', 'x'.repeat(40), ...REPO_GLOSSARY_PREFIX]) {
			assert.ok(estimateKeytermTokensConservative(term) >= estimateKeytermTokens(term), term);
		}
	});
});

suite('isKeytermLimitError (VERBA-82)', () => {
	// The SDK's DeepgramApiError for the live 400 (2026-12-21): the body is the message.
	const LIVE_MESSAGE =
		'{"err_code":"Bad Request","err_msg":"Bad Request: Keyterm limit exceeded. The maximum number of tokens across all keyterms is 500.","request_id":"r"}';

	test('matches the 400 Deepgram sends for a list over the limit', () => {
		assert.strictEqual(isKeytermLimitError(Object.assign(new Error(LIVE_MESSAGE), { status: 400 })), true);
		assert.strictEqual(isKeytermLimitError({ status: 400, message: 'KEYTERM LIMIT EXCEEDED' }), true);
	});

	test('rejects other statuses, other messages and non-errors', () => {
		assert.strictEqual(isKeytermLimitError({ status: 413, message: LIVE_MESSAGE }), false);
		assert.strictEqual(isKeytermLimitError({ status: 400, message: 'corrupt or unsupported data' }), false);
		assert.strictEqual(isKeytermLimitError({ status: 400 }), false);
		assert.strictEqual(isKeytermLimitError(new Error(LIVE_MESSAGE)), false);
		assert.strictEqual(isKeytermLimitError(null), false);
		assert.strictEqual(isKeytermLimitError(undefined), false);
	});

	test('is never taken for a refused model version (VERBA-78)', () => {
		const err = { status: 400, message: `${LIVE_MESSAGE} model version` };
		assert.strictEqual(isKeytermLimitError(err), true);
		assert.strictEqual(isVersionRejection(err), false);
	});
});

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
	});

	test('auto sends multi without detect_language, which would collapse code-switching (VERBA-74)', async () => {
		const { provider, transcribeFile } = makeProvider();
		transcribeFile.resolves(okResponse('hi', undefined));

		await provider.transcribe('audio.wav');

		const options = transcribeFile.firstCall.args[1];
		assert.strictEqual(options.language, 'multi');
		assert.ok(!('detect_language' in options), 'detect_language must not be sent');
		assert.strictEqual(options.version, DEEPGRAM_MULTI_BATCH_VERSION, 'multi pins the code-switching model');
	});

	test('a fixed language keeps the current model (no version pin)', async () => {
		const { provider, transcribeFile } = makeProvider();
		provider.setLanguage('en');
		transcribeFile.resolves(okResponse('hi', undefined));

		await provider.transcribe('audio.wav');

		assert.ok(!('version' in transcribeFile.firstCall.args[1]));
	});

	test('an explicit multi is pinned like auto', async () => {
		const { provider, transcribeFile } = makeProvider();
		provider.setLanguage('multi');
		transcribeFile.resolves(okResponse('hi', undefined));

		await provider.transcribe('audio.wav');

		assert.strictEqual(transcribeFile.firstCall.args[1].version, DEEPGRAM_MULTI_BATCH_VERSION);
	});

	test('reads the language of a multi response from the alternative (VERBA-74)', async () => {
		const { provider, transcribeFile } = makeProvider();
		transcribeFile.resolves({
			result: { results: { channels: [{ alternatives: [{ transcript: 'Hallo Welt', languages: ['de'] }] }] } },
		});

		assert.deepStrictEqual(await provider.transcribe('audio.wav'), { text: 'Hallo Welt', detectedLanguage: 'de' });
	});

	test('a mixed multi response keeps both parts and reports the majority language (VERBA-74, VERBA-79)', async () => {
		const { provider, transcribeFile } = makeProvider();
		transcribeFile.resolves({
			result: { results: { channels: [{ alternatives: [{
				transcript: 'Today we ship. Danach Doku.',
				languages: ['en', 'de'],
				words: ['en', 'en', 'en', 'de', 'de'].map(language => ({ language })),
			}] }] } },
		});

		assert.deepStrictEqual(await provider.transcribe('audio.wav'), { text: 'Today we ship. Danach Doku.', detectedLanguage: 'en', mixedLanguages: true });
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

		assert.deepStrictEqual(transcribeFile.firstCall.args[1].keyterm, ['foo', 'bar']);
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

	// VERBA-78: a refused version pin is retried once without `version`.
	function apiError(status: number, message: string): Error {
		return Object.assign(new Error(message), { status });
	}
	const NO_SUCH_VERSION =
		'{"err_code":"Bad Request","err_msg":"Bad Request: No such model/version combination found.","request_id":"r"}';
	const NO_MODEL_ACCESS =
		'{"err_code":"INSUFFICIENT_PERMISSIONS","err_msg":"Project does not have access to the requested model."}';

	test('a refused version pin (error union) is retried once without version (VERBA-78)', async () => {
		const { provider, transcribeFile } = makeProvider();
		transcribeFile.onFirstCall().resolves({ result: null, error: apiError(400, NO_SUCH_VERSION) });
		transcribeFile.onSecondCall().resolves(okResponse('hallo', undefined));
		const warn = sinon.stub(console, 'warn');
		try {
			const result = await provider.transcribe('audio.wav', ['customerLedgerId']);
			assert.strictEqual(result.text, 'hallo');
		} finally {
			warn.restore();
		}

		assert.strictEqual(transcribeFile.callCount, 2);
		const [first, second] = [transcribeFile.firstCall.args[1], transcribeFile.secondCall.args[1]];
		assert.strictEqual(first.version, DEEPGRAM_MULTI_BATCH_VERSION);
		assert.ok(!('version' in second));
		assert.deepStrictEqual({ ...second, version: first.version }, first);
		assert.strictEqual(warn.callCount, 1);
		assert.ok(!String(warn.firstCall.args[0]).includes('customerLedgerId'), 'log must not name the keyterms');
	});

	test('a 403 for the pinned model is retried and never deletes the key (VERBA-78)', async () => {
		const { provider, secretStorage, transcribeFile } = makeProvider();
		transcribeFile.onFirstCall().rejects(apiError(403, NO_MODEL_ACCESS));
		transcribeFile.onSecondCall().resolves(okResponse('hi', 'en'));
		const warn = sinon.stub(console, 'warn');
		try {
			assert.strictEqual((await provider.transcribe('audio.wav')).text, 'hi');
		} finally {
			warn.restore();
		}

		assert.strictEqual(transcribeFile.callCount, 2);
		assert.strictEqual(secretStorage.delete.called, false);
	});

	test('after a refused pin, later multi requests go out unpinned at once (VERBA-78)', async () => {
		const { provider, transcribeFile } = makeProvider();
		transcribeFile.onFirstCall().resolves({ result: null, error: apiError(400, NO_SUCH_VERSION) });
		transcribeFile.resolves(okResponse('hi', 'en'));
		const warn = sinon.stub(console, 'warn');
		try {
			await provider.transcribe('audio.wav');
			await provider.transcribe('audio.wav');
		} finally {
			warn.restore();
		}

		assert.strictEqual(transcribeFile.callCount, 3);
		assert.ok(!('version' in transcribeFile.thirdCall.args[1]));
		assert.strictEqual(warn.callCount, 1);
	});

	test('a 403 for bad credentials on a pinned request still clears the key, without a retry (VERBA-78)', async () => {
		const { provider, secretStorage, transcribeFile } = makeProvider();
		transcribeFile.rejects(apiError(403, '{"err_code":"FORBIDDEN","err_msg":"Invalid credentials."}'));

		await assert.rejects(() => provider.transcribe('audio.wav'), /Invalid Deepgram API key/);
		assert.strictEqual(transcribeFile.callCount, 1);
		assert.strictEqual(secretStorage.delete.calledOnceWith(API_KEY_STORAGE_KEY), true);
	});

	test('a 403 refusing the model on the retry keeps the key (VERBA-78)', async () => {
		const { provider, secretStorage, transcribeFile } = makeProvider();
		transcribeFile.rejects(apiError(403, NO_MODEL_ACCESS));
		const warn = sinon.stub(console, 'warn');
		try {
			await assert.rejects(() => provider.transcribe('audio.wav'), /Transcription failed: .*requested model/);
		} finally {
			warn.restore();
		}
		assert.strictEqual(transcribeFile.callCount, 2);
		assert.strictEqual(secretStorage.delete.called, false);
	});

	test('a failed retry is reported like any other error (VERBA-78)', async () => {
		const { provider, transcribeFile } = makeProvider();
		transcribeFile.resolves({ result: null, error: apiError(400, NO_SUCH_VERSION) });
		const warn = sinon.stub(console, 'warn');
		try {
			await assert.rejects(() => provider.transcribe('audio.wav'), /Transcription failed: .*No such model/);
		} finally {
			warn.restore();
		}
		assert.strictEqual(transcribeFile.callCount, 2);
	});

	for (const [label, outcome] of [
		['401', { rejects: apiError(401, 'unauthorized') }],
		['429', { resolves: { result: null, error: apiError(429, 'Too many requests for this model') } }],
		['500', { resolves: { result: null, error: apiError(500, 'model server error') } }],
		['a 400 not about the model', { resolves: { result: null, error: apiError(400, 'corrupt or unsupported data') } }],
		['a network error', { rejects: new Error('fetch failed: model host unreachable') }],
	] as const) {
		test(`${label} is not retried (VERBA-78)`, async () => {
			const { provider, transcribeFile } = makeProvider();
			if ('rejects' in outcome) {
				transcribeFile.rejects(outcome.rejects);
			} else {
				transcribeFile.resolves(outcome.resolves);
			}
			await assert.rejects(() => provider.transcribe('audio.wav'));
			assert.strictEqual(transcribeFile.callCount, 1);
		});
	}

	test('a fixed language is never retried, even on a model error (VERBA-78)', async () => {
		const { provider, transcribeFile } = makeProvider();
		provider.setLanguage('de');
		transcribeFile.resolves({ result: null, error: apiError(400, NO_SUCH_VERSION) });
		await assert.rejects(() => provider.transcribe('audio.wav'), /No such model/);
		assert.strictEqual(transcribeFile.callCount, 1);
	});

	// VERBA-82: a keyterm list over Deepgram's limit is sent once more, shorter.
	const KEYTERM_LIMIT =
		'{"err_code":"Bad Request","err_msg":"Bad Request: Keyterm limit exceeded. The maximum number of tokens across all keyterms is 500.","request_id":"r"}';
	/** Random-shaped terms: the loose estimate sends more than the conservative one. */
	const glossary = Array.from({ length: 80 }, (_, i) => letters(i, 10));

	async function quietly<T>(run: () => Promise<T>): Promise<{ value: T; warn: sinon.SinonStub }> {
		const warn = sinon.stub(console, 'warn');
		const log = sinon.stub(console, 'log');
		try {
			return { value: await run(), warn };
		} finally {
			warn.restore();
			log.restore();
		}
	}

	test('the live keyterm error text carries the marker', () => {
		assert.ok(KEYTERM_LIMIT.toLowerCase().includes(DEEPGRAM_KEYTERM_LIMIT_MARKER));
	});

	test('a keyterm list over the limit (error union) is retried once with the fallback list (VERBA-82)', async () => {
		const { provider, transcribeFile } = makeProvider();
		provider.setLanguage('de');
		transcribeFile.onFirstCall().resolves({ result: null, error: apiError(400, KEYTERM_LIMIT) });
		transcribeFile.onSecondCall().resolves(okResponse('hallo', 'de'));

		const { value, warn } = await quietly(() => provider.transcribe('audio.wav', glossary));

		assert.strictEqual(value.text, 'hallo');
		assert.strictEqual(transcribeFile.callCount, 2);
		const primary = truncateKeyterms(glossary, 'de');
		const [first, second] = [transcribeFile.firstCall.args[1], transcribeFile.secondCall.args[1]];
		assert.deepStrictEqual(first.keyterm, primary);
		assert.deepStrictEqual(second.keyterm, fallbackKeyterms(primary));
		assert.ok(second.keyterm.length < first.keyterm.length);
		assert.deepStrictEqual({ ...second, keyterm: first.keyterm }, first, 'only the keyterms change');
		assert.strictEqual(warn.callCount, 1);
		assert.ok(!String(warn.firstCall.args[0]).includes(glossary[0]), 'log must not name the keyterms');
	});

	test('a thrown keyterm limit error is retried too and never deletes the key (VERBA-82)', async () => {
		const { provider, secretStorage, transcribeFile } = makeProvider();
		provider.setLanguage('de');
		transcribeFile.onFirstCall().rejects(apiError(400, KEYTERM_LIMIT));
		transcribeFile.onSecondCall().resolves(okResponse('hallo', 'de'));

		const { value } = await quietly(() => provider.transcribe('audio.wav', glossary));

		assert.strictEqual(value.text, 'hallo');
		assert.strictEqual(transcribeFile.callCount, 2);
		assert.strictEqual(secretStorage.delete.called, false);
	});

	test('a rejected list is sent as its fallback at once the next time (VERBA-82)', async () => {
		const { provider, transcribeFile } = makeProvider();
		provider.setLanguage('de');
		transcribeFile.onFirstCall().resolves({ result: null, error: apiError(400, KEYTERM_LIMIT) });
		transcribeFile.resolves(okResponse('hallo', 'de'));

		await quietly(async () => {
			await provider.transcribe('audio.wav', glossary);
			await provider.transcribe('audio.wav', glossary);
		});

		assert.strictEqual(transcribeFile.callCount, 3);
		assert.deepStrictEqual(transcribeFile.thirdCall.args[1].keyterm, fallbackKeyterms(truncateKeyterms(glossary, 'de')));
	});

	test('a changed glossary is sent in full again after a rejection (VERBA-82)', async () => {
		const { provider, transcribeFile } = makeProvider();
		provider.setLanguage('de');
		transcribeFile.onFirstCall().resolves({ result: null, error: apiError(400, KEYTERM_LIMIT) });
		transcribeFile.resolves(okResponse('hallo', 'de'));
		const changed = ['Verba', ...glossary];

		await quietly(async () => {
			await provider.transcribe('audio.wav', glossary);
			await provider.transcribe('audio.wav', changed);
		});

		assert.strictEqual(transcribeFile.callCount, 3);
		assert.deepStrictEqual(transcribeFile.thirdCall.args[1].keyterm, truncateKeyterms(changed, 'de'));
	});

	test('a rejection counts only for its language (VERBA-83)', async () => {
		const { provider, transcribeFile } = makeProvider();
		const short = ['Verba', 'Deepgram']; // the same list in every language
		provider.setLanguage('multi');
		transcribeFile.onFirstCall().resolves({ result: null, error: apiError(400, KEYTERM_LIMIT) });
		transcribeFile.resolves(okResponse('hallo', 'de'));

		await quietly(async () => {
			await provider.transcribe('audio.wav', short);
			provider.setLanguage('de');
			await provider.transcribe('audio.wav', short);
		});

		assert.strictEqual(transcribeFile.callCount, 3);
		assert.deepStrictEqual(transcribeFile.thirdCall.args[1].keyterm, short);
	});

	test('the result names how many terms were sent, only when some were cut (VERBA-84)', async () => {
		const { provider, transcribeFile } = makeProvider();
		provider.setLanguage('de');
		transcribeFile.resolves(okResponse('hallo', 'de'));
		const long = Array.from({ length: 200 }, (_, i) => `term${i}`);

		const { value } = await quietly(async () => [
			await provider.transcribe('audio.wav', long),
			await provider.transcribe('audio.wav', ['Verba']),
			await provider.transcribe('audio.wav'),
		]);

		assert.deepStrictEqual(value[0].keytermTruncation, { sent: truncateKeyterms(long, 'de').length, total: 200 });
		assert.ok(!('keytermTruncation' in value[1]));
		assert.ok(!('keytermTruncation' in value[2]));
	});

	test('after a rejection the result counts the fallback list, also when it is sent at once (VERBA-84)', async () => {
		const { provider, transcribeFile } = makeProvider();
		provider.setLanguage('de');
		transcribeFile.onFirstCall().resolves({ result: null, error: apiError(400, KEYTERM_LIMIT) });
		transcribeFile.resolves(okResponse('hallo', 'de'));

		const { value } = await quietly(async () => [
			await provider.transcribe('audio.wav', glossary),
			await provider.transcribe('audio.wav', glossary),
		]);

		const expected = { sent: fallbackKeyterms(truncateKeyterms(glossary, 'de')).length, total: glossary.length };
		assert.deepStrictEqual(value.map((v) => v.keytermTruncation), [expected, expected]);
	});

	test('a rejected fallback list is reported, without a third request (VERBA-82)', async () => {
		const { provider, transcribeFile } = makeProvider();
		provider.setLanguage('de');
		transcribeFile.resolves({ result: null, error: apiError(400, KEYTERM_LIMIT) });

		await quietly(() => assert.rejects(() => provider.transcribe('audio.wav', glossary), {
			message: `Transcription failed: ${KEYTERM_LIMIT_MESSAGE}`,
		}));

		assert.strictEqual(transcribeFile.callCount, 2);
	});

	test('keyterm retry, then a refused pin: three requests, the last unpinned with the fallback (VERBA-78/82)', async () => {
		const { provider, transcribeFile } = makeProvider();
		transcribeFile.onCall(0).resolves({ result: null, error: apiError(400, KEYTERM_LIMIT) });
		transcribeFile.onCall(1).resolves({ result: null, error: apiError(400, NO_SUCH_VERSION) });
		transcribeFile.onCall(2).resolves(okResponse('hallo', undefined));

		const { value } = await quietly(() => provider.transcribe('audio.wav', glossary));

		assert.strictEqual(value.text, 'hallo');
		assert.strictEqual(transcribeFile.callCount, 3);
		const calls = transcribeFile.getCalls().map((c) => c.args[1]);
		const fallback = fallbackKeyterms(truncateKeyterms(glossary));
		assert.strictEqual(calls[0].version, DEEPGRAM_MULTI_BATCH_VERSION);
		assert.strictEqual(calls[1].version, DEEPGRAM_MULTI_BATCH_VERSION);
		assert.deepStrictEqual(calls[0].keyterm, truncateKeyterms(glossary, 'multi'), 'auto keeps the multi budget (VERBA-83)');
		assert.deepStrictEqual(calls[1].keyterm, fallback);
		assert.ok(!('version' in calls[2]));
		assert.deepStrictEqual(calls[2].keyterm, fallback);
	});

	test('a refused pin, then a keyterm retry: three requests, the retry unpinned (VERBA-78/82)', async () => {
		const { provider, transcribeFile } = makeProvider();
		transcribeFile.onCall(0).resolves({ result: null, error: apiError(400, NO_SUCH_VERSION) });
		transcribeFile.onCall(1).resolves({ result: null, error: apiError(400, KEYTERM_LIMIT) });
		transcribeFile.onCall(2).resolves(okResponse('hallo', undefined));

		const { value } = await quietly(() => provider.transcribe('audio.wav', glossary));

		assert.strictEqual(value.text, 'hallo');
		assert.strictEqual(transcribeFile.callCount, 3);
		const calls = transcribeFile.getCalls().map((c) => c.args[1]);
		assert.ok(!('version' in calls[1]));
		assert.ok(!('version' in calls[2]));
		assert.deepStrictEqual(calls[2].keyterm, fallbackKeyterms(truncateKeyterms(glossary)));
	});

	test('a keyterm limit error on a pinned request is not taken for a refused pin (VERBA-82)', async () => {
		const { provider, transcribeFile } = makeProvider();
		transcribeFile.onFirstCall().resolves({ result: null, error: apiError(400, `${KEYTERM_LIMIT} model version`) });
		transcribeFile.onSecondCall().resolves(okResponse('hallo', undefined));

		await quietly(() => provider.transcribe('audio.wav', glossary));

		assert.strictEqual(transcribeFile.callCount, 2);
		assert.strictEqual(transcribeFile.secondCall.args[1].version, DEEPGRAM_MULTI_BATCH_VERSION, 'the pin stays');
	});
});

suite('isVersionRejection (VERBA-78)', () => {
	test('matches 400/403/404 naming the model or version', () => {
		for (const status of [400, 403, 404]) {
			assert.strictEqual(isVersionRejection(Object.assign(new Error('No such model/version'), { status })), true);
		}
		assert.strictEqual(isVersionRejection({ status: 400, message: 'unknown VERSION' }), true);
	});

	test('rejects other statuses, other messages and non-errors', () => {
		assert.strictEqual(isVersionRejection({ status: 401, message: 'model' }), false);
		assert.strictEqual(isVersionRejection({ status: 429, message: 'model' }), false);
		assert.strictEqual(isVersionRejection({ status: 500, message: 'model' }), false);
		assert.strictEqual(isVersionRejection({ status: 400, message: 'bad audio' }), false);
		assert.strictEqual(isVersionRejection({ status: 400 }), false);
		assert.strictEqual(isVersionRejection(new Error('model')), false);
		assert.strictEqual(isVersionRejection(null), false);
		assert.strictEqual(isVersionRejection(undefined), false);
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

suite('detectedLanguageOf (VERBA-74)', () => {
	// Mirrored by `language_word_counts` in apps/macos/src-tauri/src/transcribe.rs.
	test('returns the only entry of languages', () => {
		assert.strictEqual(detectedLanguageOf({ alternatives: [{ languages: ['de'] }], detected_language: 'fr' }), 'de');
	});

	test('returns the majority language of a mixed recording (VERBA-79)', () => {
		const words = [{ language: 'en' }, { language: 'de' }, { language: 'de' }];
		assert.strictEqual(detectedLanguageOf({ alternatives: [{ languages: ['en', 'de'], words }] }), 'de');
		assert.strictEqual(detectedLanguageOf({ alternatives: [{ languages: ['en', 'de'] }], detected_language: 'fr' }), 'en');
	});

	test('languages wins over the word tags (no merging of both sources)', () => {
		const channel = { alternatives: [{ languages: ['de'], words: [{ language: 'en' }, { language: 'de' }] }] };
		assert.strictEqual(detectedLanguageOf(channel), 'de');
	});

	test('falls back to the word languages', () => {
		const single = { alternatives: [{ words: [{ language: 'en' }, { language: 'en' }, { word: 'x' }] }] };
		assert.strictEqual(detectedLanguageOf(single), 'en');
		const mixed = { alternatives: [{ words: [{ language: 'de' }, { language: 'en' }, { language: 'en' }] }] };
		assert.strictEqual(detectedLanguageOf(mixed), 'en');
	});

	test('falls back to the channel detected_language of a detect_language response', () => {
		assert.strictEqual(detectedLanguageOf({ alternatives: [{ languages: [] }], detected_language: 'de' }), 'de');
	});

	test('returns undefined without any language or for malformed fields', () => {
		assert.strictEqual(detectedLanguageOf({ alternatives: [{ languages: [''], words: [] }], detected_language: '' }), undefined);
		assert.strictEqual(detectedLanguageOf(undefined), undefined);
		assert.strictEqual(detectedLanguageOf({ alternatives: [{ languages: 'en', words: 'x' }] }), undefined);
	});
});

suite('majorityLanguage (VERBA-79)', () => {
	const words = (...languages: string[]) => languages.map(language => ({ word: 'x', language }));

	test('one listed language wins, whatever the word tags say', () => {
		assert.strictEqual(majorityLanguage(['de'], words('de', 'de')), 'de');
		assert.strictEqual(majorityLanguage(['de', 'de'], words('en', 'en')), 'de');
	});

	test('mixed: the language with the most words, not the first one spoken or listed', () => {
		assert.strictEqual(majorityLanguage(['en', 'de'], words('en', 'de', 'de')), 'de');
		assert.strictEqual(majorityLanguage([], words('en', 'de', 'fr', 'de')), 'de');
	});

	test('tie: the language listed first, without a list the one spoken first', () => {
		assert.strictEqual(majorityLanguage(['de', 'en'], words('en', 'de')), 'de');
		assert.strictEqual(majorityLanguage(undefined, words('en', 'de')), 'en');
	});

	test('no usable words: the first listed language (Deepgram sorts by word count)', () => {
		assert.strictEqual(majorityLanguage(['en', 'de'], undefined), 'en');
		assert.strictEqual(majorityLanguage(['en', 'de'], [{ word: 'x' }, null, { language: '' }]), 'en');
	});

	test('no language at all, or malformed fields: undefined', () => {
		assert.strictEqual(majorityLanguage([], []), undefined);
		assert.strictEqual(majorityLanguage('en', 'x'), undefined);
		assert.strictEqual(majorityLanguage([''], [{ language: 1 }]), undefined);
	});
});

suite('mixesLanguages (VERBA-79)', () => {
	const mixes = (alternative: unknown) => mixesLanguages({ alternatives: [alternative] });

	test('true for several listed or, without a list, several tagged languages', () => {
		assert.strictEqual(mixes({ languages: ['en', 'de'] }), true);
		assert.strictEqual(mixes({ words: [{ language: 'en' }, { language: 'de' }] }), true);
	});

	test('false for one language, none, or malformed input', () => {
		assert.strictEqual(mixes({ languages: ['de'], words: [{ language: 'en' }, { language: 'de' }] }), false);
		assert.strictEqual(mixes({ languages: ['de', 'de'] }), false);
		assert.strictEqual(mixes({ words: [{ language: 'en' }, { language: 'en' }, {}] }), false);
		assert.strictEqual(mixes({}), false);
		assert.strictEqual(mixesLanguages(undefined), false);
	});
});

suite('cleanupLanguageContext (VERBA-79)', () => {
	test('passes the detected language, but only as mixedMainLanguage for a mixed recording', () => {
		assert.deepStrictEqual(cleanupLanguageContext({ detectedLanguage: 'de' }), { detectedLanguage: 'de' });
		assert.deepStrictEqual(cleanupLanguageContext({ detectedLanguage: 'de', mixedLanguages: true }), { mixedMainLanguage: 'de' });
		assert.strictEqual(cleanupLanguageContext({}).detectedLanguage, undefined);
	});
});
