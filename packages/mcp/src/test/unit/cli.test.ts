import * as assert from 'assert';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createServer as createNetServer, type AddressInfo } from 'node:net';
import * as path from 'node:path';

import { parseArgs } from '../../cli';
import { EXIT_PORT_IN_USE } from '../../http';
import { scrubTranscriptExcerpt } from '../../stdoutGuard';
import { CLI, PACKAGE_ROOT, httpPost, rpcMessages, tinyWav, tmpDir } from '../helpers';

/** An env without API keys and with an isolated config dir. */
async function isolatedEnv(): Promise<NodeJS.ProcessEnv> {
	const env: NodeJS.ProcessEnv = { ...process.env, XDG_CONFIG_HOME: await tmpDir() };
	for (const k of ['VERBA_DEEPGRAM_API_KEY', 'DEEPGRAM_API_KEY', 'VERBA_ANTHROPIC_API_KEY', 'ANTHROPIC_API_KEY', 'VERBA_MCP_KEYCHAIN']) {
		delete env[k];
	}
	return env;
}

/** Preload that answers Deepgram's /v1/listen locally (see fakeDeepgramFetch.ts). */
const FAKE_DEEPGRAM = path.join(PACKAGE_ROOT, 'dist', 'test', 'fakeDeepgramFetch.js');

/** Writes a small WAV into the env's config dir and returns its path. */
async function wavIn(env: NodeJS.ProcessEnv): Promise<string> {
	const { writeFileSync } = await import('node:fs');
	const file = path.join(env.XDG_CONFIG_HOME!, 'speech.wav');
	writeFileSync(file, tinyWav());
	return file;
}

async function freePort(): Promise<number> {
	return new Promise((resolve) => {
		const s = createNetServer().listen(0, '127.0.0.1', () => {
			const port = (s.address() as AddressInfo).port;
			s.close(() => resolve(port));
		});
	});
}

function waitFor(child: ChildProcess, pattern: RegExp, ms = 8000): Promise<string> {
	return new Promise((resolve, reject) => {
		let err = '';
		const timer = setTimeout(() => reject(new Error(`timeout waiting for ${pattern}; stderr: ${err}`)), ms);
		child.stderr!.on('data', (c) => {
			err += c;
			if (pattern.test(err)) {
				clearTimeout(timer);
				resolve(err);
			}
		});
	});
}

function exitOf(child: ChildProcess, ms = 4000): Promise<number | null> {
	return new Promise((resolve, reject) => {
		if (child.exitCode !== null) {
			resolve(child.exitCode);
			return;
		}
		const timer = setTimeout(() => reject(new Error('process did not exit in time')), ms);
		child.once('exit', (code) => { clearTimeout(timer); resolve(code); });
	});
}

suite('parseArgs', () => {
	test('defaults to stdio', () => {
		assert.deepStrictEqual(parseArgs([]), { command: 'serve', http: false, keychain: false, keysFromStdin: false });
	});

	test('parses the HTTP options', () => {
		const o = parseArgs(['--http', '--port', '7400', '--token-file', '/t', '--keychain']);
		assert.strictEqual(o.http, true);
		assert.strictEqual(o.port, 7400);
		assert.strictEqual(o.tokenFile, '/t');
		assert.strictEqual(o.keychain, true);
	});

	test('rejects bad input', () => {
		assert.throws(() => parseArgs(['--port', '80']), /between 1024/);
		assert.throws(() => parseArgs(['--port']), /needs a value/);
		assert.throws(() => parseArgs(['--bogus']), /unknown argument/);
		assert.throws(() => parseArgs(['--keys-from-stdin']), /requires --http/);
	});
});

// VERBA-55: core logs transcript excerpts; stderr of the app-hosted server is mcp.log on disk.
suite('scrubTranscriptExcerpt', () => {
	test('drops the text of core transcript excerpts, keeps length and language', () => {
		assert.strictEqual(
			scrubTranscriptExcerpt('[Verba] Deepgram raw response (12 chars, lang=de): Geheimes Memo'),
			'[Verba] Deepgram raw response (12 chars, lang=de): [transcript omitted]',
		);
		assert.strictEqual(scrubTranscriptExcerpt('[Verba] Claude response (9 chars): Zeile 1\nZeile 2'), '[Verba] Claude response (9 chars): [transcript omitted]');
		assert.strictEqual(scrubTranscriptExcerpt('[Verba] Claude streaming response (3 chars): abc'), '[Verba] Claude streaming response (3 chars): [transcript omitted]');
	});

	test('leaves other log lines alone', () => {
		for (const line of ['[Verba] API overloaded (attempt 1/3), retrying in 500ms…', '[verba-mcp] serving on stdio', 'note: [Verba] Claude response (1 chars): x']) {
			assert.strictEqual(scrubTranscriptExcerpt(line), line);
		}
	});
});

suite('cli process', function () {
	this.timeout(20000);

	test('stdout guard: console.log/info/debug go to stderr', () => {
		const script = `require(${JSON.stringify(path.join(PACKAGE_ROOT, 'dist', 'stdoutGuard.js'))}); console.log('L'); console.info('I'); console.debug('D');`;
		const r = spawnSync(process.execPath, ['-e', script], { encoding: 'utf-8' });
		assert.strictEqual(r.stdout, '');
		assert.match(r.stderr, /L[\s\S]*I[\s\S]*D/);
	});

	test('stdio: every stdout line is a JSON-RPC message and the tool list is right', async () => {
		const child = spawn(process.execPath, [CLI], { env: await isolatedEnv(), stdio: ['pipe', 'pipe', 'pipe'] });
		let out = '';
		child.stdout!.on('data', (c) => (out += c));
		const ready = waitFor(child, /serving on stdio/);
		await ready;
		const send = (m: unknown): boolean => child.stdin!.write(`${JSON.stringify(m)}\n`);
		send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '0' } } });
		send({ jsonrpc: '2.0', method: 'notifications/initialized' });
		send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
		send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'verba_list_templates', arguments: {} } });
		const deadline = Date.now() + 5000;
		while (!out.includes('"id":3') && Date.now() < deadline) {
			await new Promise((r) => setTimeout(r, 50));
		}
		child.stdin!.end();
		child.kill();
		const lines = out.split('\n').filter(Boolean);
		assert.ok(lines.length >= 3, out);
		const msgs = lines.map((l) => JSON.parse(l));
		for (const m of msgs) {
			assert.strictEqual(m.jsonrpc, '2.0');
		}
		const tools = msgs.find((m) => m.id === 2).result.tools.map((t: { name: string }) => t.name).sort();
		assert.deepStrictEqual(tools, ['verba_get_glossary', 'verba_list_templates', 'verba_suggest_glossary', 'verba_transcribe']);
		assert.strictEqual(msgs.find((m) => m.id === 3).result.isError, undefined);
	});

	test('--keys-from-stdin: serves HTTP, never echoes the keys, exits when stdin closes', async () => {
		const env = await isolatedEnv();
		const port = await freePort();
		const tokenFile = path.join(env.XDG_CONFIG_HOME!, 'tok');
		const child = spawn(process.execPath, [CLI, '--http', '--port', String(port), '--token-file', tokenFile, '--keys-from-stdin'], { env, stdio: ['pipe', 'pipe', 'pipe'] });
		let all = '';
		child.stdout!.on('data', (c) => (all += c));
		child.stderr!.on('data', (c) => (all += c));
		const ready = waitFor(child, /serving on http/);
		child.stdin!.write('{"deepgram":"DG-SECRET-1","anthropic":"ANT-SECRET-2"}\n');
		await ready;
		const { readFileSync } = await import('node:fs');
		const token = readFileSync(tokenFile, 'utf-8').trim();
		const r = await httpPost(port, { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }, { authorization: `Bearer ${token}` });
		assert.strictEqual(r.status, 200);
		assert.ok(rpcMessages(r.body)[0].result.tools.length >= 3);
		child.stdin!.end();
		assert.strictEqual(await exitOf(child, 2000), 0, 'exits within 2 s of stdin EOF');
		assert.ok(!all.includes('DG-SECRET-1') && !all.includes('ANT-SECRET-2'), 'no key in stdout/stderr');
	});

	// VERBA-55: the real CLI with the real @deepgram/sdk (only fetch is faked)
	// must transcribe a WAV; it failed with "Unknown transcription source type".
	test('stdio: verba_transcribe returns the transcript of a WAV', async () => {
		const env: NodeJS.ProcessEnv = { ...(await isolatedEnv()), VERBA_MCP_FAKE_DEEPGRAM: '1', VERBA_DEEPGRAM_API_KEY: 'test-key' };
		const file = await wavIn(env);
		const child = spawn(process.execPath, ['--require', FAKE_DEEPGRAM, CLI], { env, stdio: ['pipe', 'pipe', 'pipe'] });
		let out = '';
		let err = '';
		child.stdout!.on('data', (c) => (out += c));
		child.stderr!.on('data', (c) => (err += c));
		try {
			await waitFor(child, /serving on stdio/);
			const send = (m: unknown): boolean => child.stdin!.write(`${JSON.stringify(m)}\n`);
			send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '0' } } });
			send({ jsonrpc: '2.0', method: 'notifications/initialized' });
			send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'verba_transcribe', arguments: { path: file, cleanup: false } } });
			const deadline = Date.now() + 8000;
			while (!out.includes('"id":2') && Date.now() < deadline) {
				await new Promise((r) => setTimeout(r, 50));
			}
		} finally {
			child.stdin!.end();
			child.kill();
		}
		const reply = out.split('\n').filter(Boolean).map((l) => JSON.parse(l)).find((m) => m.id === 2);
		assert.ok(reply, `no reply; stdout: ${out}; stderr: ${err}`);
		assert.strictEqual(reply.result.isError, undefined, reply.result.content?.[0]?.text);
		const result = JSON.parse(reply.result.content[0].text);
		assert.strictEqual(result.text, `fake transcript of ${tinyWav().length} bytes`);
		assert.strictEqual(result.cleaned, false);
		assert.match(err, /Deepgram raw response \(\d+ chars, lang=unknown\): \[transcript omitted\]/);
		assert.ok(!err.includes('fake transcript'), `transcript text in stderr: ${err}`);
	});

	test('--http: verba_transcribe returns the transcript of a WAV', async () => {
		const env: NodeJS.ProcessEnv = { ...(await isolatedEnv()), VERBA_MCP_FAKE_DEEPGRAM: '1' };
		const file = await wavIn(env);
		const port = await freePort();
		const tokenFile = path.join(env.XDG_CONFIG_HOME!, 'tok');
		const child = spawn(process.execPath, ['--require', FAKE_DEEPGRAM, CLI, '--http', '--port', String(port), '--token-file', tokenFile, '--keys-from-stdin'], { env, stdio: ['pipe', 'pipe', 'pipe'] });
		try {
			const ready = waitFor(child, /serving on http/);
			child.stdin!.write('{"deepgram":"test-key"}\n');
			await ready;
			const { readFileSync } = await import('node:fs');
			const auth = { authorization: `Bearer ${readFileSync(tokenFile, 'utf-8').trim()}` };
			const r = await httpPost(port, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'verba_transcribe', arguments: { path: file, cleanup: false } } }, auth);
			assert.strictEqual(r.status, 200, r.body);
			const reply = rpcMessages(r.body)[0];
			assert.strictEqual(reply.result.isError, undefined, reply.result.content?.[0]?.text);
			assert.strictEqual(JSON.parse(reply.result.content[0].text).text, `fake transcript of ${tinyWav().length} bytes`);
		} finally {
			child.stdin!.end();
			child.kill();
		}
	});

	test('--keys-from-stdin with a malformed payload exits non-zero without echoing it', async () => {
		const env = await isolatedEnv();
		const port = await freePort();
		const child = spawn(process.execPath, [CLI, '--http', '--port', String(port), '--token-file', path.join(env.XDG_CONFIG_HOME!, 't'), '--keys-from-stdin'], { env });
		let err = '';
		child.stderr!.on('data', (c) => (err += c));
		child.stdin!.write('{"deepgram":"LEAK-ME"\n');
		const code = await exitOf(child);
		assert.strictEqual(code, 1);
		assert.ok(!err.includes('LEAK-ME'), err);
	});

	test('a busy port ends with the dedicated exit code', async () => {
		const blocker = createNetServer();
		const port = await new Promise<number>((resolve) => blocker.listen(0, '127.0.0.1', () => resolve((blocker.address() as AddressInfo).port)));
		try {
			const env = await isolatedEnv();
			const child = spawn(process.execPath, [CLI, '--http', '--port', String(port), '--token-file', path.join(env.XDG_CONFIG_HOME!, 't')], { env });
			assert.strictEqual(await exitOf(child, 8000), EXIT_PORT_IN_USE);
		} finally {
			blocker.close();
		}
	});
});
