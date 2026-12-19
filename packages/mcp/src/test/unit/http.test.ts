import * as assert from 'assert';
import { promises as fs } from 'node:fs';
import type { AddressInfo, Server } from 'node:net';
import * as path from 'node:path';

import { ObjectConfigProvider, resolveConfig } from '@verba/core';

import { ensureToken, hasValidBearer, rotateToken, startHttpServer } from '../../http';
import { createServer } from '../../server';
import { httpPost, rpcMessages, tmpDir } from '../helpers';

const TOKEN = 'a'.repeat(64);

const listTools = { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} };

suite('HTTP mode', () => {
	let server: Server;
	let port: number;

	suiteSetup(async () => {
		const config = resolveConfig(new ObjectConfigProvider({}));
		server = await startHttpServer({
			port: 0,
			token: TOKEN,
			createMcpServer: () => createServer({
				version: 't',
				loadConfig: async () => ({ config, mcp: { exposeHistory: false }, warnings: [] }),
				readText: async () => { throw Object.assign(new Error(), { code: 'ENOENT' }); },
				createTranscriber: () => ({ name: 's', setLanguage() {}, async transcribe() { return { text: 'x' }; } }),
				createCleanup: () => ({ setGlossary() {}, setExpansions() {}, async process(i) { return i; } }),
				redact: (t) => t,
			}),
		});
		port = (server.address() as AddressInfo).port;
	});

	suiteTeardown(() => new Promise<void>((resolve) => server.close(() => resolve())));

	test('listens on 127.0.0.1 only', () => {
		assert.strictEqual((server.address() as AddressInfo).address, '127.0.0.1');
	});

	test('a valid bearer token gets tools/list', async () => {
		const r = await httpPost(port, listTools, { authorization: `Bearer ${TOKEN}` });
		assert.strictEqual(r.status, 200, r.body);
		const tools = rpcMessages(r.body)[0].result.tools.map((t: { name: string }) => t.name);
		assert.ok(tools.includes('verba_transcribe'));
	});

	test('a missing or wrong token is 401', async () => {
		assert.strictEqual((await httpPost(port, listTools)).status, 401);
		assert.strictEqual((await httpPost(port, listTools, { authorization: `Bearer ${'b'.repeat(64)}` })).status, 401);
		assert.strictEqual((await httpPost(port, listTools, { authorization: `Basic ${TOKEN}` })).status, 401);
	});

	test('a foreign Host header is 403 (DNS rebinding), even with the token', async () => {
		const r = await httpPost(port, listTools, { authorization: `Bearer ${TOKEN}`, host: 'evil.example:80' });
		assert.strictEqual(r.status, 403);
	});

	test('a foreign Origin is 403, even with the token', async () => {
		const r = await httpPost(port, listTools, { authorization: `Bearer ${TOKEN}`, origin: 'https://evil.example' });
		assert.strictEqual(r.status, 403);
	});

	test('other paths are 404', async () => {
		assert.strictEqual((await httpPost(port, listTools, { authorization: `Bearer ${TOKEN}` }, '/other')).status, 404);
	});

	test('a busy port rejects with EADDRINUSE', async () => {
		await assert.rejects(
			startHttpServer({ port, token: TOKEN, createMcpServer: () => { throw new Error('unused'); } }),
			(err: NodeJS.ErrnoException) => err.code === 'EADDRINUSE',
		);
	});
});

suite('token file', () => {
	test('ensureToken creates a 64-hex token with mode 0600 and reuses it', async () => {
		const file = path.join(await tmpDir(), 'sub', 'mcp-token');
		const token = await ensureToken(file);
		assert.match(token, /^[0-9a-f]{64}$/);
		assert.strictEqual((await fs.stat(file)).mode & 0o777, 0o600);
		assert.strictEqual(await ensureToken(file), token);
	});

	test('ensureToken tightens a group/world-readable file', async () => {
		const file = path.join(await tmpDir(), 'mcp-token');
		await fs.writeFile(file, `${'c'.repeat(64)}\n`, { mode: 0o644 });
		const orig = console.error;
		console.error = () => {};
		try {
			assert.strictEqual(await ensureToken(file), 'c'.repeat(64));
		} finally {
			console.error = orig;
		}
		assert.strictEqual((await fs.stat(file)).mode & 0o777, 0o600);
	});

	test('rotateToken replaces the token', async () => {
		const file = path.join(await tmpDir(), 'mcp-token');
		const a = await rotateToken(file);
		const b = await rotateToken(file);
		assert.notStrictEqual(a, b);
	});

	test('hasValidBearer is strict', () => {
		assert.strictEqual(hasValidBearer(`Bearer ${TOKEN}`, TOKEN), true);
		assert.strictEqual(hasValidBearer(`bearer ${TOKEN}`, TOKEN), true);
		assert.strictEqual(hasValidBearer(`Bearer ${TOKEN}x`, TOKEN), false);
		assert.strictEqual(hasValidBearer(undefined, TOKEN), false);
		assert.strictEqual(hasValidBearer('Bearer', TOKEN), false);
	});
});
