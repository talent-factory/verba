import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { ObjectConfigProvider, parseExpansions, resolveConfig, skippedExpansionsWarning, type ResolvedConfig } from '@verba/core';

/** MCP-specific settings from the `mcp.*` section of config.json. */
export interface McpSettings {
	/** `mcp.exposeHistory: true` registers the history tools (opt-in). */
	exposeHistory: boolean;
	/** `mcp.port` for `--http` when no `--port` is given. */
	port?: number;
}

export interface LoadedConfig {
	config: ResolvedConfig;
	mcp: McpSettings;
	/** Problems the caller should surface (never thrown). */
	warnings: string[];
}

/** `$XDG_CONFIG_HOME/verba`, else `~/.config/verba` (same rule as the macOS app's `config.rs`). */
export function configDir(env: NodeJS.ProcessEnv = process.env, home: string = os.homedir()): string {
	const xdg = env.XDG_CONFIG_HOME;
	const base = xdg && xdg.trim() ? xdg : path.join(home, '.config');
	return path.join(base, 'verba');
}

export function configPath(env: NodeJS.ProcessEnv = process.env, home: string = os.homedir()): string {
	return path.join(configDir(env, home), 'config.json');
}

export type ReadText = (file: string) => Promise<string>;
const readUtf8: ReadText = (file) => fs.readFile(file, 'utf-8');

function isPort(v: unknown): v is number {
	return typeof v === 'number' && Number.isInteger(v) && v >= 1024 && v <= 65535;
}

/**
 * Reads and resolves `config.json` via `@verba/core`. Never throws: a missing
 * file means defaults; an unreadable or malformed file means defaults plus a
 * warning (and history stays off, like the app does with a broken file).
 */
export async function loadVerbaConfig(file: string = configPath(), read: ReadText = readUtf8): Promise<LoadedConfig> {
	const warnings: string[] = [];
	let obj: Record<string, unknown> = {};
	let malformed = false;
	try {
		const parsed: unknown = JSON.parse(await read(file));
		if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
			obj = parsed as Record<string, unknown>;
		} else {
			malformed = true;
			warnings.push(`${file} is not a JSON object; using defaults`);
		}
	} catch (err) {
		if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
			malformed = true;
			const detail = err instanceof SyntaxError ? 'invalid JSON syntax' : (err as Error)?.message ?? String(err);
			warnings.push(`could not read ${file} (${detail}); using defaults`);
		}
	}
	const provider = new ObjectConfigProvider(obj);
	const port = provider.get<unknown>('mcp.port', undefined);
	if (port !== undefined && !isPort(port)) {
		warnings.push('mcp.port must be an integer between 1024 and 65535; ignored');
	}
	const { skipped } = parseExpansions(provider.get<unknown>('expansions', undefined));
	if (skipped > 0) {
		warnings.push(skippedExpansionsWarning(skipped, 'config.json'));
	}
	const config = resolveConfig(provider);
	// VERBA-15/96: the cloud defaults must not stand in for a broken file — the
	// user may have chosen `local`. An unknown provider skips the cleanup and
	// refuses the transcription.
	if (malformed) {
		config.cleanupProvider = '';
		config.provider = '';
	}
	return {
		config,
		mcp: {
			exposeHistory: !malformed && provider.get<unknown>('mcp.exposeHistory', false) === true,
			port: isPort(port) ? port : undefined,
		},
		warnings,
	};
}
