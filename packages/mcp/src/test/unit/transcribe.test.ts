import * as assert from 'assert';

import { ANTHROPIC_API_KEY_STORAGE_KEY, LocalCleanupService, NoSpeechError, ObjectConfigProvider, resolveConfig, type ResolvedConfig } from '@verba/core';

import { ReadOnlySecretStore, staticKeySource, type KeySource } from '../../secrets';
import { cleanupLanguage, McpCleanupService, resolveTemplate, TRANSCRIBE_MS_PER_MIB, TRANSCRIBE_TIMEOUT_MS, transcribeAudio, transcribeTimeoutFor, type Cleanup, type Transcriber } from '../../transcribe';

const cfg = (raw: Record<string, unknown> = {}): ResolvedConfig => resolveConfig(new ObjectConfigProvider(raw));

function transcriber(text = 'roh text', detectedLanguage = 'de'): Transcriber & { language?: string; glossary?: string[]; calls: number } {
	const t = {
		name: 'stub',
		calls: 0,
		language: undefined as string | undefined,
		glossary: undefined as string[] | undefined,
		setLanguage(l: string) { t.language = l; },
		async transcribe(_file: string, glossary?: string[]) { t.calls++; t.glossary = glossary; return { text, detectedLanguage }; },
	};
	return t;
}

function cleanup(impl: (input: string) => Promise<string> = async (i) => `clean(${i})`): Cleanup & { calls: number; prompt?: string; glossary?: string[] } {
	const c = {
		calls: 0,
		prompt: undefined as string | undefined,
		glossary: undefined as string[] | undefined,
		setGlossary(g: string[]) { c.glossary = g; },
		setExpansions() {},
		async process(input: string, ctx?: { templatePrompt?: string }) { c.calls++; c.prompt = ctx?.templatePrompt; return impl(input); },
	};
	return c;
}

suite('transcribeAudio', () => {
	test('transcribes, cleans up with the active template and passes the glossary', async () => {
		const t = transcriber();
		const c = cleanup();
		const config = cfg({ transcription: { language: 'de' } });
		const r = await transcribeAudio({ file: '/a.wav' }, { config, glossary: ['Verba'], transcriber: t, cleanup: c });
		assert.strictEqual(r.text, 'clean(roh text)');
		assert.strictEqual(r.rawTranscript, 'roh text');
		assert.strictEqual(r.cleaned, true);
		assert.strictEqual(r.template, config.activeTemplate.name);
		assert.strictEqual(t.language, 'de');
		assert.deepStrictEqual(t.glossary, ['Verba']);
		assert.deepStrictEqual(c.glossary, ['Verba']);
		assert.strictEqual(c.prompt, config.activeTemplate.prompt);
	});

	test('an explicit language also overrides config.language in the cleanup prompt', async () => {
		const seen: (string | undefined)[] = [];
		const c: Cleanup = {
			setGlossary() {},
			setExpansions() {},
			async process(input: string, ctx?: { detectedLanguage?: string }) { seen.push(ctx?.detectedLanguage); return input; },
		};
		const config = cfg({ language: 'de' });
		await transcribeAudio({ file: '/a.wav' }, { config, glossary: [], transcriber: transcriber('t', 'de'), cleanup: c });
		await transcribeAudio({ file: '/a.wav', language: 'en' }, { config, glossary: [], transcriber: transcriber('t', 'en'), cleanup: c });
		await transcribeAudio({ file: '/a.wav', language: 'multi' }, { config, glossary: [], transcriber: transcriber('t', 'fr'), cleanup: c });
		assert.deepStrictEqual(seen, ['de', 'en', 'fr']);
	});

	test('a mixed recording reports the majority language but gives the cleanup no hint (VERBA-79)', async () => {
		const seen: (string | undefined)[] = [];
		const c: Cleanup = {
			setGlossary() {},
			setExpansions() {},
			async process(input: string, ctx?: { detectedLanguage?: string }) { seen.push(ctx?.detectedLanguage); return input; },
		};
		const mixed: Transcriber = {
			...transcriber(),
			async transcribe() { return { text: 't', detectedLanguage: 'de', mixedLanguages: true }; },
		};
		const r = await transcribeAudio({ file: '/a.wav' }, { config: cfg(), glossary: [], transcriber: mixed, cleanup: c });
		await transcribeAudio({ file: '/a.wav', language: 'multi' }, { config: cfg(), glossary: [], transcriber: mixed, cleanup: c });

		assert.strictEqual(r.detectedLanguage, 'de');
		assert.deepStrictEqual(seen, [undefined, undefined]);
	});

	test('cleanupLanguage keeps detection for multi/auto and only passes codes core accepts', () => {
		assert.strictEqual(cleanupLanguage('auto', 'en'), 'en');
		assert.strictEqual(cleanupLanguage('multi', undefined), undefined);
		assert.strictEqual(cleanupLanguage('en-US', 'de'), 'en-US');
		assert.strictEqual(cleanupLanguage('es-419', 'es'), 'es');
		assert.strictEqual(cleanupLanguage('zh-Hant-TW', 'zh'), 'zh');
	});

	test('regional and script subtags are accepted as transcription language', async () => {
		for (const language of ['es-419', 'zh-Hant-TW']) {
			const t = transcriber();
			await transcribeAudio({ file: '/a.wav', language }, { config: cfg(), glossary: [], transcriber: t, cleanup: cleanup() });
			assert.strictEqual(t.language, language);
		}
	});

	test('keys are read before any timer starts; a slow Keychain answer is no API timeout', async () => {
		const t = transcriber();
		const c = cleanup();
		const r = await transcribeAudio({ file: '/a.wav' }, {
			config: cfg(), glossary: [], transcriber: t, cleanup: c,
			transcribeTimeoutMs: 20, cleanupTimeoutMs: 20,
			prepareKeys: async (names) => { await new Promise((res) => setTimeout(res, 60)); return new Set(names); },
		});
		assert.strictEqual(r.cleaned, true);
		assert.deepStrictEqual(r.warnings, []);
	});

	test('a missing Deepgram key fails before transcribing; a missing Anthropic key skips cleanup', async () => {
		const t = transcriber();
		await assert.rejects(
			transcribeAudio({ file: '/a.wav' }, { config: cfg(), glossary: [], transcriber: t, cleanup: cleanup(), prepareKeys: async () => new Set() }),
			/Deepgram API key not configured/,
		);
		assert.strictEqual(t.calls, 0);
		const c = cleanup();
		const r = await transcribeAudio({ file: '/a.wav' }, {
			config: cfg(), glossary: [], transcriber: transcriber(), cleanup: c,
			prepareKeys: async () => new Set(['deepgram'] as const),
		});
		assert.strictEqual(r.cleaned, false);
		assert.strictEqual(c.calls, 0);
		assert.match(r.warnings.join(), /cleanup skipped.*Anthropic API key not configured/);
	});

	test('cleanup.provider "local" cleans locally, never with Claude, and needs no Anthropic key (VERBA-15)', async () => {
		const claude = cleanup();
		const local = cleanup(async (i) => `local(${i})`);
		const asked: string[][] = [];
		const r = await transcribeAudio({ file: '/a.wav' }, {
			config: cfg({ cleanup: { provider: 'local' } }), glossary: ['Verba'], transcriber: transcriber(), cleanup: claude, localCleanup: local,
			prepareKeys: async (names) => { asked.push([...names]); return new Set(['deepgram'] as const); },
		});
		assert.strictEqual(r.text, 'local(roh text)');
		assert.strictEqual(r.cleaned, true);
		assert.strictEqual(claude.calls, 0);
		assert.deepStrictEqual(local.glossary, ['Verba']);
		assert.deepStrictEqual(asked, [['deepgram']]);
	});

	test('a discarded local result (model answered the dictation) is reported, not returned as cleaned (VERBA-15)', async () => {
		const real = new LocalCleanupService({
			post: async () => ({ status: 200, body: JSON.stringify({ message: { content: 'Die Katze sitzt am Fenster still. '.repeat(6) } }) }),
			get: async () => ({ status: 200, body: '{"models":[]}' }),
		});
		const r = await transcribeAudio({ file: '/a.wav' }, {
			config: cfg({ cleanup: { provider: 'local' } }), glossary: [], transcriber: transcriber(), cleanup: cleanup(), localCleanup: real,
		});
		assert.strictEqual(r.text, 'roh text');
		assert.strictEqual(r.cleaned, false);
		assert.match(r.warnings.join(), /cleanup failed.*answered the dictation/);
	});

	test('a non-string cleanup.provider or a flat "cleanup": "local" is refused, never Claude (VERBA-15)', async () => {
		for (const section of [{ provider: ['local'] }, 'local', null]) {
			const claude = cleanup();
			const r = await transcribeAudio({ file: '/a.wav' }, {
				config: cfg({ cleanup: section }), glossary: [], transcriber: transcriber(), cleanup: claude,
			});
			assert.strictEqual(r.cleaned, false, JSON.stringify(section));
			assert.strictEqual(claude.calls, 0, JSON.stringify(section));
		}
	});

	test('a local or unknown cleanup provider without a local cleanup skips the cleanup, nothing to Claude (VERBA-15)', async () => {
		for (const provider of ['local', 'lokal']) {
			const claude = cleanup();
			const r = await transcribeAudio({ file: '/a.wav' }, {
				config: cfg({ cleanup: { provider } }), glossary: [], transcriber: transcriber(), cleanup: claude,
			});
			assert.strictEqual(r.text, 'roh text');
			assert.strictEqual(r.cleaned, false);
			assert.strictEqual(claude.calls, 0);
			assert.match(r.warnings.join(), /cleanup skipped.*nothing was sent to Claude/);
		}
	});

	test('a named template is used; an unknown name fails with the list', async () => {
		const config = cfg();
		const c = cleanup();
		const name = config.templates[1].name;
		const r = await transcribeAudio({ file: '/a.wav', template: name }, { config, glossary: [], transcriber: transcriber(), cleanup: c });
		assert.strictEqual(r.template, name);
		assert.strictEqual(c.prompt, config.templates[1].prompt);
		assert.throws(() => resolveTemplate(config, 'Nope'), new RegExp(`available: .*${config.templates[0].name}`));
	});

	test('cleanup: false never calls Anthropic', async () => {
		const c = cleanup();
		const r = await transcribeAudio({ file: '/a.wav', cleanup: false }, { config: cfg(), glossary: [], transcriber: transcriber(), cleanup: c });
		assert.strictEqual(c.calls, 0);
		assert.strictEqual(r.cleaned, false);
		assert.strictEqual(r.text, 'roh text');
	});

	test('a failing cleanup returns the raw transcript with a warning', async () => {
		const c = cleanup(async () => { throw new Error('Anthropic rate limit reached.'); });
		const r = await transcribeAudio({ file: '/a.wav' }, { config: cfg(), glossary: [], transcriber: transcriber(), cleanup: c });
		assert.strictEqual(r.cleaned, false);
		assert.strictEqual(r.text, 'roh text');
		assert.match(r.warnings.join(), /rate limit/);
	});

	test('a cleanup that never settles times out instead of hanging', async () => {
		const c = cleanup(() => new Promise<string>(() => {}));
		const r = await transcribeAudio({ file: '/a.wav' }, { config: cfg(), glossary: [], transcriber: transcriber(), cleanup: c, cleanupTimeoutMs: 50 });
		assert.strictEqual(r.cleaned, false);
		assert.match(r.warnings.join(), /timed out/);
	});

	test('a transcription that never settles times out', async () => {
		const t = transcriber();
		t.transcribe = () => new Promise(() => {});
		await assert.rejects(
			transcribeAudio({ file: '/a.wav' }, { config: cfg(), glossary: [], transcriber: t, cleanup: cleanup(), transcribeTimeoutMs: 50 }),
			/transcription timed out.*may still complete and be billed/,
		);
	});

	test('the transcription timeout grows with the file size', () => {
		const MiB = 1024 * 1024;
		assert.strictEqual(transcribeTimeoutFor(0), TRANSCRIBE_TIMEOUT_MS);
		assert.strictEqual(transcribeTimeoutFor(Number.NaN), TRANSCRIBE_TIMEOUT_MS);
		assert.strictEqual(transcribeTimeoutFor(1), TRANSCRIBE_TIMEOUT_MS + TRANSCRIBE_MS_PER_MIB);
		assert.strictEqual(transcribeTimeoutFor(100 * MiB), TRANSCRIBE_TIMEOUT_MS + 100 * TRANSCRIBE_MS_PER_MIB);
		assert.ok(transcribeTimeoutFor(100 * 1000 * 1000) > 4 * 60_000, 'a 100 MB file gets more than 4 minutes');
	});

	test('no speech becomes a clear error', async () => {
		const t = transcriber();
		t.transcribe = async () => { throw new NoSpeechError('empty'); };
		await assert.rejects(transcribeAudio({ file: '/a.wav' }, { config: cfg(), glossary: [], transcriber: t, cleanup: cleanup() }), /no speech/);
	});

	test('provider "local" is an error, with no cloud fallback', async () => {
		const t = transcriber();
		await assert.rejects(
			transcribeAudio({ file: '/a.wav' }, { config: cfg({ transcription: { provider: 'local' } }), glossary: [], transcriber: t, cleanup: cleanup() }),
			/does not support/,
		);
		assert.strictEqual(t.calls, 0);
	});

	test('an unknown provider is an error too, nothing goes to Deepgram (VERBA-96)', async () => {
		for (const transcription of [{ provider: 'Local' }, { provider: '' }, 'local']) {
			const t = transcriber();
			await assert.rejects(
				transcribeAudio({ file: '/a.wav' }, { config: cfg({ transcription }), glossary: [], transcriber: t, cleanup: cleanup() }),
				/transcription\.provider.*Nothing was sent/,
			);
			assert.strictEqual(t.calls, 0);
		}
	});

	test('an invalid language is rejected before any API call', async () => {
		const t = transcriber();
		await assert.rejects(
			transcribeAudio({ file: '/a.wav', language: 'de; DROP' }, { config: cfg(), glossary: [], transcriber: t, cleanup: cleanup() }),
			/invalid language/,
		);
		assert.strictEqual(t.calls, 0);
	});
});

suite('McpCleanupService with ReadOnlySecretStore', () => {
	const silenced = async <T>(fn: () => Promise<T>): Promise<T> => {
		const [log, err, warn] = [console.log, console.error, console.warn];
		console.log = console.error = console.warn = () => {};
		try { return await fn(); } finally { console.log = log; console.error = err; console.warn = warn; }
	};

	test('a 401 from Anthropic reports the invalid key but deletes nothing', async () => {
		let reads = 0;
		const source: KeySource = async (name) => { reads++; return name === 'anthropic' ? 'sk-ant-test-KEY' : undefined; };
		const store = new ReadOnlySecretStore(source);
		let deleted = false;
		const origDelete = store.delete.bind(store);
		store.delete = async (key: string) => { deleted = true; return origDelete(key); };
		const fetch401 = async (): Promise<Response> =>
			new Response(JSON.stringify({ type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } }), {
				status: 401,
				headers: { 'content-type': 'application/json' },
			});
		const service = new McpCleanupService(store, undefined, { fetch: fetch401 as never, maxRetries: 0 });
		const r = await silenced(() => transcribeAudio({ file: '/a.wav' }, { config: cfg(), glossary: [], transcriber: transcriber(), cleanup: service }));
		assert.strictEqual(r.cleaned, false);
		assert.match(r.warnings.join(), /Invalid Anthropic API key/);
		assert.ok(!JSON.stringify(r).includes('sk-ant-test-KEY'), 'the key never appears in the result');
		assert.strictEqual(deleted, true, 'core asked to delete the key');
		assert.strictEqual(await store.get(ANTHROPIC_API_KEY_STORAGE_KEY), 'sk-ant-test-KEY', 'the key source is unchanged');
		assert.ok(reads >= 1);
	});

	test('a missing Anthropic key fails with the configuration hint, not a prompt', async () => {
		const service = new McpCleanupService(new ReadOnlySecretStore(staticKeySource({})));
		const r = await silenced(() => transcribeAudio({ file: '/a.wav' }, { config: cfg(), glossary: [], transcriber: transcriber(), cleanup: service }));
		assert.match(r.warnings.join(), /VERBA_ANTHROPIC_API_KEY/);
	});
});

suite('transcribeAudio: keyterm truncation (VERBA-84)', () => {
	const truncated = (): Transcriber => ({
		...transcriber(),
		async transcribe() { return { text: 'roh', detectedLanguage: 'de', keytermTruncation: { sent: 32, total: 204 } }; },
	});
	const NOTICE = /only the first 32 of 204 glossary terms.*other 172.*verba_get_glossary/;

	test('every way to return a transcript carries the warning', async () => {
		const base = () => ({ config: cfg(), glossary: ['Verba'], transcriber: truncated(), cleanup: cleanup() });
		const results = [
			await transcribeAudio({ file: '/a.wav' }, base()),
			await transcribeAudio({ file: '/a.wav', cleanup: false }, base()),
			await transcribeAudio({ file: '/a.wav' }, { ...base(), config: cfg({ cleanup: { provider: 'nope' } }) }),
			await transcribeAudio({ file: '/a.wav' }, { ...base(), prepareKeys: async () => new Set(['deepgram'] as const) }),
			await transcribeAudio({ file: '/a.wav' }, { ...base(), cleanup: cleanup(async () => { throw new Error('boom'); }) }),
		];
		assert.deepStrictEqual(results.map((r) => r.warnings.length), [1, 1, 2, 2, 2]);
		for (const r of results) {
			assert.match(r.warnings[0], NOTICE);
		}
	});

	test('no warning when every term was sent', async () => {
		const r = await transcribeAudio({ file: '/a.wav' }, { config: cfg(), glossary: ['Verba'], transcriber: transcriber(), cleanup: cleanup() });
		assert.deepStrictEqual(r.warnings, []);
	});
});
