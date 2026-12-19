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
		if (token.length >= 32) {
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

/** Writes a fresh random token (mode 0600) and returns it. */
export async function rotateToken(file: string): Promise<string> {
	await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
	const token = randomBytes(32).toString('hex');
	await fs.writeFile(file, `${token}\n`, { mode: 0o600 });
	await fs.chmod(file, 0o600);
	return token;
}

/** Constant-time check of `Authorization: Bearer <token>`. */
export function hasValidBearer(header: string | undefined, token: string): boolean {
	const match = /^Bearer\s+(\S+)\s*$/i.exec(header ?? '');
	if (!match) {
		return false;
	}
	const given = Buffer.from(match[1]);
	const expected = Buffer.from(token);
	return given.length === expected.length && timingSafeEqual(given, expected);
}

export interface HttpOptions {
	port: number;
	token: string;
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
		const url = new URL(req.url ?? '/', 'http://localhost');
		if (url.pathname !== MCP_PATH) {
			res.writeHead(404).end();
			return;
		}
		if (!validateHost(req, res) || !validateOrigin(req, res)) {
			return; // the guard already answered 403
		}
		if (!hasValidBearer(req.headers.authorization, opts.token)) {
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

	const httpServer = createHttpServer((req, res) => void handler(req, res));
	return new Promise((resolve, reject) => {
		httpServer.once('error', reject);
		httpServer.listen(opts.port, HTTP_HOST, () => {
			httpServer.off('error', reject);
			resolve(httpServer);
		});
	});
}
