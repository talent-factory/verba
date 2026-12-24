import { randomBytes, timingSafeEqual } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { createServer as createHttpServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import * as path from 'node:path';

import { localhostHostValidation, localhostOriginValidation, NodeStreamableHTTPServerTransport } from '@modelcontextprotocol/node';
import type { McpServer } from '@modelcontextprotocol/server';

/** Fixed: the HTTP mode never listens on another interface. */
export const HTTP_HOST = '127.0.0.1';
export const DEFAULT_PORT = 7311;
export const MCP_PATH = '/mcp';
/** Exit code for "port already in use" (the macOS app does not restart on it). */
export const EXIT_PORT_IN_USE = 3;

/**
 * Reads the bearer token, creating a random one (mode 0600) on first use. An
 * existing file readable by group/others is tightened to 0600.
 */
export async function ensureToken(file: string): Promise<string> {
	try {
		const stat = await fs.stat(file);
		if ((stat.mode & 0o077) !== 0) {
			await fs.chmod(file, 0o600);
			console.error(`[verba-mcp] tightened permissions of ${file} to 0600`);
		}
		const token = (await fs.readFile(file, 'utf-8')).trim();
		if (token.length >= MIN_TOKEN_CHARS) {
			return token;
		}
		console.error(`[verba-mcp] token in ${file} is too short; generating a new one`);
	} catch (err) {
		if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
			throw err;
		}
	}
	return rotateToken(file);
}

/**
 * Writes a fresh random token (mode 0600) and returns it. Written to a temp
 * file and renamed, so a running server never reads a half-written token.
 */
export async function rotateToken(file: string): Promise<string> {
	await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
	const token = randomBytes(32).toString('hex');
	const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
	try {
		await fs.writeFile(tmp, `${token}\n`, { mode: 0o600 });
		await fs.chmod(tmp, 0o600);
		await fs.rename(tmp, file);
	} catch (err) {
		await fs.rm(tmp, { force: true });
		throw err;
	}
	return token;
}

/** Minimum length of an accepted token (the generated ones have 64). */
const MIN_TOKEN_CHARS = 32;

/**
 * The current token of `file`, re-read whenever the file changes, so
 * `verba-mcp rotate-token` takes effect in a running server: the old token is
 * refused from the next request on. A missing, unreadable or too short file
 * refuses every request (fail closed) until a valid token is written.
 */
export function fileTokenSource(file: string, initial: string): () => Promise<string> {
	let token = initial;
	let stamp: string | undefined;
	return async () => {
		try {
			const st = await fs.stat(file);
			const now = `${st.mtimeMs}:${st.size}:${st.ino}`;
			if (now !== stamp) {
				stamp = now;
				const next = (await fs.readFile(file, 'utf-8')).trim();
				token = next.length >= MIN_TOKEN_CHARS ? next : '';
				if (!token) {
					console.error(`[verba-mcp] token in ${file} is too short; refusing requests until it is fixed`);
				}
			}
		} catch {
			stamp = '';
			token = '';
		}
		return token;
	};
}

/** Constant-time check of `Authorization: Bearer <token>`. */
export function hasValidBearer(header: string | undefined, token: string): boolean {
	const match = /^Bearer\s+(\S+)\s*$/i.exec(header ?? '');
	if (!match) {
		return false;
	}
	if (!token) {
		return false;
	}
	const given = Buffer.from(match[1]);
	const expected = Buffer.from(token);
	return given.length === expected.length && timingSafeEqual(given, expected);
}

export interface HttpOptions {
	port: number;
	/** The token, or a source asked per request (see `fileTokenSource`). */
	token: string | (() => Promise<string>);
	/** A fresh MCP server per request (stateless transport). */
	createMcpServer: () => McpServer;
}

/**
 * Serves MCP over Streamable HTTP on 127.0.0.1 only. Order of checks: path,
 * Host (DNS rebinding), Origin, bearer token; only then the request reaches
 * MCP. Resolves once listening; rejects with the listen error (e.g. EADDRINUSE).
 */
export function startHttpServer(opts: HttpOptions): Promise<Server> {
	const validateHost = localhostHostValidation();
	const validateOrigin = localhostOriginValidation();

	const handler = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
		// The request target is untrusted: `//` is no valid URL and would throw.
		const url = URL.parse(req.url ?? '/', 'http://localhost');
		if (!url) {
			res.writeHead(400).end();
			return;
		}
		if (url.pathname !== MCP_PATH) {
			res.writeHead(404).end();
			return;
		}
		if (!validateHost(req, res) || !validateOrigin(req, res)) {
			return; // the guard already answered 403
		}
		const token = typeof opts.token === 'string' ? opts.token : await opts.token();
		if (!hasValidBearer(req.headers.authorization, token)) {
			res.writeHead(401, { 'WWW-Authenticate': 'Bearer' }).end();
			return;
		}
		const server = opts.createMcpServer();
		const transport = new NodeStreamableHTTPServerTransport({ sessionIdGenerator: undefined });
		res.on('close', () => {
			void transport.close();
			void server.close();
		});
		try {
			await server.connect(transport);
			await transport.handleRequest(req, res);
		} catch (err) {
			console.error('[verba-mcp] HTTP request failed:', err instanceof Error ? err.message : String(err));
			if (!res.headersSent) {
				res.writeHead(500).end();
			}
		}
	};

	const httpServer = createHttpServer((req, res) => {
		// An unhandled rejection would end the process (e.g. an unreadable token file).
		handler(req, res).catch((err: unknown) => {
			console.error('[verba-mcp] HTTP request failed:', err instanceof Error ? err.message : String(err));
			if (!res.headersSent) { res.writeHead(500); }
			res.end();
		});
	});
	return new Promise((resolve, reject) => {
		httpServer.once('error', reject);
		httpServer.listen(opts.port, HTTP_HOST, () => {
			httpServer.off('error', reject);
			resolve(httpServer);
		});
	});
}
