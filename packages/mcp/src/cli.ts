#!/usr/bin/env node
// Must stay the first import: redirects console output away from stdout (the
// stdio protocol channel) before @verba/core is loaded. See stdoutGuard.ts.
import './stdoutGuard';

import { readFileSync } from 'node:fs';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { createInterface } from 'node:readline';

import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { DeepgramProvider, fetchOllamaTransport, LocalCleanupService } from '@verba/core';

import { readAudioBytes } from './audioFile';
import { configDir, loadVerbaConfig } from './configFile';
import { SqliteCliHistoryReader } from './history';
import { DEFAULT_PORT, ensureToken, EXIT_PORT_IN_USE, fileTokenSource, MCP_PATH, rotateToken, startHttpServer, HTTP_HOST } from './http';
import {
	chainKeySources,
	envKeySource,
	keychainKeySource,
	KeyRedactor,
	missingKeyMessage,
	parseKeyPayload,
	ReadOnlySecretStore,
	redactConsole,
	staticKeySource,
	type KeyName,
	type KeySource,
} from './secrets';
import { readGlossaryText } from './repoFiles';
import { createServer, type ServerDeps } from './server';
import { McpCleanupService } from './transcribe';

export interface CliOptions {
	command: 'serve' | 'rotate-token' | 'help' | 'version';
	http: boolean;
	port?: number;
	tokenFile?: string;
	keychain: boolean;
	keysFromStdin: boolean;
}

const USAGE = `Usage: verba-mcp [options]
       verba-mcp rotate-token [--token-file <path>]

Verba MCP server. Default transport: stdio (for "claude mcp add verba -- verba-mcp").

Options:
  --http                 Serve Streamable HTTP on ${HTTP_HOST} (path ${MCP_PATH}) instead of stdio
  --port <n>             HTTP port (default: mcp.port from config.json, else ${DEFAULT_PORT})
  --token-file <path>    Bearer token file (default: <config dir>/mcp-token, created 0600)
  --keychain             Also read API keys from the Verba app's macOS Keychain entries
                         (same as VERBA_MCP_KEYCHAIN=1)
  --keys-from-stdin      Read the API keys as one JSON line from stdin and exit when stdin
                         closes (used by the macOS app; requires --http)
  -h, --help             Show this help
  -v, --version          Show the version

API keys: VERBA_DEEPGRAM_API_KEY / DEEPGRAM_API_KEY and VERBA_ANTHROPIC_API_KEY /
ANTHROPIC_API_KEY. verba-mcp never stores or deletes keys.`;

export function parseArgs(argv: readonly string[]): CliOptions {
	const opts: CliOptions = { command: 'serve', http: false, keychain: false, keysFromStdin: false };
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		const value = (): string => {
			const v = argv[++i];
			if (v === undefined || v.startsWith('--')) {
				throw new Error(`${arg} needs a value`);
			}
			return v;
		};
		switch (arg) {
			case 'rotate-token': opts.command = 'rotate-token'; break;
			case '--http': opts.http = true; break;
			case '--port': {
				const port = Number(value());
				if (!Number.isInteger(port) || port < 1024 || port > 65535) {
					throw new Error('--port must be an integer between 1024 and 65535');
				}
				opts.port = port;
				break;
			}
			case '--token-file': opts.tokenFile = value(); break;
			case '--keychain': opts.keychain = true; break;
			case '--keys-from-stdin': opts.keysFromStdin = true; break;
			case '-h': case '--help': opts.command = 'help'; break;
			case '-v': case '--version': opts.command = 'version'; break;
			default: throw new Error(`unknown argument: ${arg}`);
		}
	}
	if (opts.keysFromStdin && !opts.http) {
		throw new Error('--keys-from-stdin requires --http (stdin is the protocol channel in stdio mode)');
	}
	return opts;
}

function packageVersion(): string {
	try {
		return JSON.parse(readFileSync(path.join(__dirname, '..', 'package.json'), 'utf-8')).version ?? '0.0.0';
	} catch {
		return '0.0.0';
	}
}

/**
 * Reads the first stdin line as the key payload; afterwards stdin stays open as
 * the parent's lifeline: EOF (the app quit or crashed) ends the process.
 */
function readKeysFromStdin(): Promise<KeySource> {
	return new Promise((resolve, reject) => {
		const rl = createInterface({ input: process.stdin, terminal: false });
		let first = true;
		rl.on('line', (line) => {
			if (!first) {
				return;
			}
			first = false;
			try {
				resolve(staticKeySource(parseKeyPayload(line)));
			} catch (err) {
				reject(err);
			}
		});
		rl.on('close', () => {
			if (first) {
				reject(new Error('stdin closed before the key payload arrived'));
			} else {
				console.error('[verba-mcp] stdin closed (parent gone); exiting');
				process.exit(0);
			}
		});
	});
}

async function main(): Promise<void> {
	const opts = parseArgs(process.argv.slice(2));
	const version = packageVersion();
	const tokenFile = opts.tokenFile ?? path.join(configDir(), 'mcp-token');

	if (opts.command === 'help') { console.error(USAGE); return; }
	if (opts.command === 'version') { console.error(version); return; }
	if (opts.command === 'rotate-token') {
		await rotateToken(tokenFile);
		console.error(`[verba-mcp] new token written to ${tokenFile} (update your MCP client's Authorization header; a running verba-mcp refuses the old token from its next request on)`);
		return;
	}

	const redactor = new KeyRedactor();
	const useKeychain = opts.keychain || process.env.VERBA_MCP_KEYCHAIN === '1';
	const source: KeySource = opts.keysFromStdin
		? await readKeysFromStdin()
		: useKeychain ? chainKeySources(envKeySource(), keychainKeySource()) : envKeySource();
	redactConsole((text) => redactor.redact(text));
	const keys = redactor.wrap(source);
	const secrets = new ReadOnlySecretStore(keys);

	const startup = await loadVerbaConfig();
	for (const w of startup.warnings) {
		console.error(`[verba-mcp] ${w}`);
	}
	const deps: ServerDeps = {
		version,
		loadConfig: () => loadVerbaConfig(),
		readText: readGlossaryText,
		createTranscriber: () => new DeepgramProvider(secrets, readAudioBytes, async () => {
			throw new Error(missingKeyMessage('deepgram'));
		}),
		createCleanup: () => new McpCleanupService(secrets),
		createLocalCleanup: (model) => new LocalCleanupService(fetchOllamaTransport(), model),
		history: startup.mcp.exposeHistory ? new SqliteCliHistoryReader() : undefined,
		redact: (text) => redactor.redact(text),
		prepareKeys: async (names) => {
			const have = new Set<KeyName>();
			for (const name of names) {
				if (await keys(name)) {
					have.add(name);
				}
			}
			return have;
		},
	};
	console.error(`[verba-mcp] history tools ${deps.history ? 'enabled' : 'disabled (set mcp.exposeHistory: true to enable)'}`);

	if (!opts.http) {
		await serveStdio(() => createServer(deps));
		console.error('[verba-mcp] serving on stdio');
		return;
	}

	const port = opts.port ?? startup.mcp.port ?? DEFAULT_PORT;
	const token = await ensureToken(tokenFile);
	try {
		await startHttpServer({ port, token: fileTokenSource(tokenFile, token), createMcpServer: () => createServer(deps) });
	} catch (err) {
		if ((err as NodeJS.ErrnoException)?.code === 'EADDRINUSE') {
			console.error(`[verba-mcp] port ${port} on ${HTTP_HOST} is already in use (is another verba-mcp running?)`);
			process.exit(EXIT_PORT_IN_USE);
		}
		throw err;
	}
	console.error(`[verba-mcp] serving on http://${HTTP_HOST}:${port}${MCP_PATH} (bearer token in ${tokenFile})`);
}

if (require.main === module) {
	main().catch((err) => {
		console.error(`[verba-mcp] ${err instanceof Error ? err.message : String(err)}`);
		process.exit(1);
	});
}
