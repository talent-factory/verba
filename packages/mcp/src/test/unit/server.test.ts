import * as assert from 'assert';

import { ObjectConfigProvider, resolveConfig } from '@verba/core';

import type { LoadedConfig } from '../../configFile';
import type { HistoryReader } from '../../history';
import { createServer, TOOL_NAMES, type ServerDeps } from '../../server';
import type { Cleanup, Transcriber } from '../../transcribe';
import { callTool, connect } from '../helpers';

function deps(over: Partial<ServerDeps> = {}, raw: Record<string, unknown> = {}, files: Record<string, string> = {}): ServerDeps {
	const loaded: LoadedConfig = { config: resolveConfig(new ObjectConfigProvider(raw)), mcp: { exposeHistory: false }, warnings: [] };
	const createTranscriber = (): Transcriber => ({
		name: 'stub',
		setLanguage() {},
		async transcribe() { return { text: 'raw words', detectedLanguage: 'en' }; },
	});
	const createCleanup = (): Cleanup => ({ setGlossary() {}, setExpansions() {}, async process(i) { return `clean ${i}`; } });
	return {
		version: '0.0.0-test',
		loadConfig: async () => loaded,
		readText: async (file) => {
			if (file in files) { return files[file]; }
			throw Object.assign(new Error('missing'), { code: 'ENOENT' });
		},
		createTranscriber,
		createCleanup,
		redact: (t) => t,
		validateAudio: async (p) => p,
		...over,
	};
}

suite('createServer', () => {
	test('lists the base tools; history tools only when a reader is given', async () => {
		const names = async (d: ServerDeps): Promise<string[]> => {
			const client = await connect(createServer(d));
			const res = await client.call('tools/list');
			await client.close();
			return res.result.tools.map((t: { name: string }) => t.name).sort();
		};
		assert.deepStrictEqual(await names(deps()), [TOOL_NAMES.glossary, TOOL_NAMES.suggestGlossary, TOOL_NAMES.listTemplates, TOOL_NAMES.transcribe].sort());
		const history: HistoryReader = { list: async () => ({ entries: [] }), search: async () => ({ entries: [] }) };
		assert.ok((await names(deps({ history }))).includes(TOOL_NAMES.searchHistory));
	});

	test('every tool is marked read-only', async () => {
		const history: HistoryReader = { list: async () => ({ entries: [] }), search: async () => ({ entries: [] }) };
		const client = await connect(createServer(deps({ history })));
		const res = await client.call('tools/list');
		for (const tool of res.result.tools) {
			assert.strictEqual(tool.annotations?.readOnlyHint, true, tool.name);
		}
	});

	test('verba_list_templates returns the templates and the active one', async () => {
		const client = await connect(createServer(deps({}, { activeTemplate: 'Commit Message' })));
		const r = await callTool(client, TOOL_NAMES.listTemplates);
		assert.strictEqual(r.isError, false);
		assert.strictEqual(r.json.active, 'Commit Message');
		assert.ok(r.json.templates.length >= 1);
	});

	test('verba_get_glossary merges project and global terms', async () => {
		const client = await connect(createServer(deps({}, { glossary: ['Global', 'Both'] }, { '/proj/.verba-glossary.json': '["Project", "Both"]' })));
		const r = await callTool(client, TOOL_NAMES.glossary, { projectRoot: '/proj' });
		assert.deepStrictEqual(r.json.merged, ['Global', 'Both', 'Project']);
		assert.deepStrictEqual(r.json.warnings, []);
	});

	test('verba_get_glossary lists important terms first, from either source (VERBA-70)', async () => {
		const client = await connect(createServer(deps(
			{},
			{ glossary: ['Global', { term: 'Star', important: true }] },
			{ '/proj/.verba-glossary.json': '["Project", {"term": "Pin", "important": true}]' },
		)));
		const r = await callTool(client, TOOL_NAMES.glossary, { projectRoot: '/proj' });
		assert.deepStrictEqual(r.json.merged, ['Star', 'Pin', 'Global', 'Project']);
		assert.deepStrictEqual(r.json.global, ['Star', 'Global']);
		assert.deepStrictEqual(r.json.project, ['Pin', 'Project']);
	});

	test('verba_get_glossary: no file is fine, an invalid file is a warning', async () => {
		const client = await connect(createServer(deps({}, {}, { '/bad/.verba-glossary.json': '{"x":1}' })));
		assert.deepStrictEqual((await callTool(client, TOOL_NAMES.glossary, { projectRoot: '/empty' })).json.project, []);
		const bad = await callTool(client, TOOL_NAMES.glossary, { projectRoot: '/bad' });
		assert.strictEqual(bad.isError, false);
		assert.match(bad.json.warnings.join(), /JSON array/);
	});

	test('verba_get_glossary reports what is sent and warns over the limit (VERBA-96)', async () => {
		const file = (n: number): Record<string, string> => ({ '/p/.verba-glossary.json': JSON.stringify(Array.from({ length: n }, (_, i) => `T${i}`)) });
		const small = (await callTool(await connect(createServer(deps({}, {}, file(40)))), TOOL_NAMES.glossary, { projectRoot: '/p' })).json;
		assert.deepStrictEqual([small.projectTermsSent, small.projectTermLimit, small.warnings], [40, 40, []]);
		const big = (await callTool(await connect(createServer(deps({}, {}, file(190)))), TOOL_NAMES.glossary, { projectRoot: '/p' })).json;
		assert.strictEqual(big.project.length, 190, 'nothing is cut');
		assert.ok(big.projectTermsSent < 190);
		assert.match(big.warnings.join(), /190 terms, more than the limit of 40.*Do not shorten/);
	});

	test('verba_get_glossary without projectRoot answers as before', async () => {
		const r = await callTool(await connect(createServer(deps({}, { glossary: ['Global'] }))), TOOL_NAMES.glossary);
		assert.deepStrictEqual(r.json, { global: ['Global'], project: [], merged: ['Global'], warnings: [] });
	});

	test('verba_get_glossary rejects a relative projectRoot', async () => {
		const client = await connect(createServer(deps()));
		const r = await callTool(client, TOOL_NAMES.glossary, { projectRoot: 'proj' });
		assert.strictEqual(r.isError, true);
	});

	test('verba_transcribe returns the cleaned text', async () => {
		const client = await connect(createServer(deps()));
		const r = await callTool(client, TOOL_NAMES.transcribe, { path: '/a.wav' });
		assert.strictEqual(r.isError, false);
		assert.strictEqual(r.json.text, 'clean raw words');
		assert.strictEqual(r.json.cleaned, true);
	});

	test('verba_transcribe passes on the keyterm warning; the terms are "merged" of verba_get_glossary (VERBA-84)', async () => {
		let passed: string[] | undefined;
		const createTranscriber = (): Transcriber => ({
			name: 'truncating',
			setLanguage() {},
			async transcribe(_file, glossary) { passed = glossary; return { text: 'raw', keytermTruncation: { sent: 1, total: 3 } }; },
		});
		const files = { '/proj/.verba-glossary.json': '["Project", {"term": "Pin", "important": true}]' };
		const client = await connect(createServer(deps({ createTranscriber }, { glossary: ['Global'] }, files)));

		const r = await callTool(client, TOOL_NAMES.transcribe, { path: '/a.wav', projectRoot: '/proj' });
		const glossary = await callTool(client, TOOL_NAMES.glossary, { projectRoot: '/proj' });

		assert.match(r.json.warnings.join(), /only the first 1 of 3 glossary terms/);
		assert.deepStrictEqual(passed, glossary.json.merged);
	});

	test('parallel transcribe calls keep their own language and glossary', async () => {
		const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 5));
		// Stubs that, like core, read their settings only after an await.
		const createTranscriber = (): Transcriber => {
			let language = '';
			return {
				name: 'yielding',
				setLanguage(l) { language = l; },
				async transcribe() { await tick(); return { text: `lang=${language}` }; },
			};
		};
		const createCleanup = (): Cleanup => {
			let glossary: string[] = [];
			return {
				setGlossary(g) { glossary = g; },
				setExpansions() {},
				async process(input) { await tick(); return `${input} glossary=${glossary.join('+')}`; },
			};
		};
		const files = { '/a/.verba-glossary.json': '["Alpha"]', '/b/.verba-glossary.json': '["Beta"]' };
		const client = await connect(createServer(deps({ createTranscriber, createCleanup }, {}, files)));
		const [a, b] = await Promise.all([
			callTool(client, TOOL_NAMES.transcribe, { path: '/x.wav', language: 'de', projectRoot: '/a' }),
			callTool(client, TOOL_NAMES.transcribe, { path: '/y.wav', language: 'en', projectRoot: '/b' }),
		]);
		assert.strictEqual(a.json.text, 'lang=de glossary=Alpha');
		assert.strictEqual(b.json.text, 'lang=en glossary=Beta');
	});

	test('errors are tool errors, and known keys are redacted from them', async () => {
		const d = deps({
			validateAudio: async () => { throw new Error('boom with KEY-123'); },
			redact: (t) => t.split('KEY-123').join('[redacted]'),
		});
		const client = await connect(createServer(d));
		const r = await callTool(client, TOOL_NAMES.transcribe, { path: '/a.wav' });
		assert.strictEqual(r.isError, true);
		assert.strictEqual(r.text, 'boom with [redacted]');
	});

	test('history tools pass limit/offset and the query through', async () => {
		const seen: unknown[] = [];
		const history: HistoryReader = {
			list: async (l, o) => { seen.push(['list', l, o]); return { entries: [] }; },
			search: async (q, l, o) => { seen.push(['search', q, l, o]); return { entries: [], notice: 'n' }; },
		};
		const client = await connect(createServer(deps({ history })));
		await callTool(client, TOOL_NAMES.listHistory, {});
		const r = await callTool(client, TOOL_NAMES.searchHistory, { query: 'abc', limit: 5, offset: 10 });
		assert.strictEqual(r.json.notice, 'n');
		assert.deepStrictEqual(seen, [['list', 20, 0], ['search', 'abc', 5, 10]]);
	});

	test('history limits above 100 are rejected by the schema', async () => {
		const history: HistoryReader = { list: async () => ({ entries: [] }), search: async () => ({ entries: [] }) };
		const client = await connect(createServer(deps({ history })));
		const r = await callTool(client, TOOL_NAMES.listHistory, { limit: 1000 });
		assert.strictEqual(r.isError, true);
	});
});
