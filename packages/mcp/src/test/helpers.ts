import { request } from 'node:http';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import type { McpServer } from '@modelcontextprotocol/server';

/** Package root (dist/test → ../..). */
export const PACKAGE_ROOT = path.join(__dirname, '..', '..');
export const REPO_ROOT = path.join(PACKAGE_ROOT, '..', '..');
export const CLI = path.join(PACKAGE_ROOT, 'dist', 'cli.js');

export async function tmpDir(prefix = 'verba-mcp-test-'): Promise<string> {
	return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

type JsonRpc = { jsonrpc: '2.0'; id?: number; method?: string; params?: unknown; result?: any; error?: any };

/**
 * Minimal in-process client: a linked transport pair that speaks raw JSON-RPC
 * to an McpServer (no client package needed).
 */
export async function connect(server: McpServer): Promise<{ call(method: string, params?: unknown): Promise<JsonRpc>; close(): Promise<void> }> {
	let nextId = 1;
	const pending = new Map<number, (msg: JsonRpc) => void>();
	const transport = {
		onmessage: undefined as undefined | ((msg: unknown) => void),
		onclose: undefined as undefined | (() => void),
		onerror: undefined as undefined | ((err: Error) => void),
		async start(): Promise<void> {},
		async send(msg: JsonRpc): Promise<void> {
			if (msg.id !== undefined && pending.has(msg.id)) {
				pending.get(msg.id)!(msg);
				pending.delete(msg.id);
			}
		},
		async close(): Promise<void> {
			transport.onclose?.();
		},
	};
	await server.connect(transport as never);
	const call = (method: string, params?: unknown): Promise<JsonRpc> =>
		new Promise((resolve) => {
			const id = nextId++;
			pending.set(id, resolve);
			transport.onmessage?.({ jsonrpc: '2.0', id, method, params });
		});
	await call('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } });
	transport.onmessage?.({ jsonrpc: '2.0', method: 'notifications/initialized' });
	return { call, close: () => server.close() };
}

/** Calls a tool and returns its parsed JSON text (or the raw text on error). */
export async function callTool(client: Awaited<ReturnType<typeof connect>>, name: string, args: Record<string, unknown> = {}): Promise<{ isError: boolean; text: string; json?: any }> {
	const res = await client.call('tools/call', { name, arguments: args });
	if (res.error) {
		return { isError: true, text: String(res.error.message) };
	}
	const text: string = res.result?.content?.[0]?.text ?? '';
	let json: unknown;
	try {
		json = JSON.parse(text);
	} catch {
		json = undefined;
	}
	return { isError: !!res.result?.isError, text, json };
}

export interface HttpReply {
	status: number;
	body: string;
}

/** Raw HTTP POST (node:http allows setting Host, unlike fetch). */
export function httpPost(port: number, body: unknown, headers: Record<string, string> = {}, urlPath = '/mcp'): Promise<HttpReply> {
	return new Promise((resolve, reject) => {
		const data = JSON.stringify(body);
		const req = request(
			{
				host: '127.0.0.1',
				port,
				path: urlPath,
				method: 'POST',
				headers: {
					'content-type': 'application/json',
					accept: 'application/json, text/event-stream',
					'content-length': Buffer.byteLength(data),
					...headers,
				},
			},
			(res) => {
				let out = '';
				res.setEncoding('utf-8');
				res.on('data', (c) => (out += c));
				res.on('end', () => resolve({ status: res.statusCode ?? 0, body: out }));
			},
		);
		req.on('error', reject);
		req.end(data);
	});
}

/** Extracts JSON-RPC messages from a JSON or SSE response body. */
export function rpcMessages(body: string): JsonRpc[] {
	const trimmed = body.trim();
	if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
		const parsed = JSON.parse(trimmed);
		return Array.isArray(parsed) ? parsed : [parsed];
	}
	return trimmed
		.split('\n')
		.filter((l) => l.startsWith('data:'))
		.map((l) => JSON.parse(l.slice(5).trim()));
}

/** A minimal valid PCM WAV (44-byte header + a few samples). */
export function tinyWav(): Buffer {
	const samples = 16;
	const buf = Buffer.alloc(44 + samples * 2);
	buf.write('RIFF', 0, 'latin1');
	buf.writeUInt32LE(36 + samples * 2, 4);
	buf.write('WAVE', 8, 'latin1');
	buf.write('fmt ', 12, 'latin1');
	buf.writeUInt32LE(16, 16);
	buf.writeUInt16LE(1, 20);
	buf.writeUInt16LE(1, 22);
	buf.writeUInt32LE(16000, 24);
	buf.writeUInt32LE(32000, 28);
	buf.writeUInt16LE(2, 32);
	buf.writeUInt16LE(16, 34);
	buf.write('data', 36, 'latin1');
	buf.writeUInt32LE(samples * 2, 40);
	return buf;
}
