import { execFile } from 'node:child_process';
import { format } from 'node:util';

import { ANTHROPIC_API_KEY_STORAGE_KEY, API_KEY_STORAGE_KEY, type SecretStore } from '@verba/core';

/** The two BYOK keys the server needs. */
export type KeyName = 'deepgram' | 'anthropic';

/** core storage key → key name (`API_KEY_STORAGE_KEY` is Deepgram's). */
const STORAGE_KEYS: Record<string, KeyName> = {
	[API_KEY_STORAGE_KEY]: 'deepgram',
	[ANTHROPIC_API_KEY_STORAGE_KEY]: 'anthropic',
};

/** Env names per key, `VERBA_`-prefixed first. Same allowlist as the macOS app
 *  (`apps/macos/src-tauri/src/env.rs`, `envAwareSecretStore.ts`). */
export const ENV_NAMES: Record<KeyName, readonly string[]> = {
	deepgram: ['VERBA_DEEPGRAM_API_KEY', 'DEEPGRAM_API_KEY'],
	anthropic: ['VERBA_ANTHROPIC_API_KEY', 'ANTHROPIC_API_KEY'],
};

/** Keychain service of the macOS app (`secret.rs`). */
export const KEYCHAIN_SERVICE = 'ch.talent-factory.verba';

/** A read-only key source. Resolves `undefined` when it has no (usable) key. */
export type KeySource = (name: KeyName) => Promise<string | undefined>;

function usable(v: string | undefined): string | undefined {
	const t = v?.trim();
	return t ? t : undefined;
}

/** Keys from the environment (K1). */
export function envKeySource(env: NodeJS.ProcessEnv = process.env): KeySource {
	return async (name) => {
		for (const envName of ENV_NAMES[name]) {
			const v = usable(env[envName]);
			if (v) {
				return v;
			}
		}
		return undefined;
	};
}

/** Runs a program without a shell; resolves stdout, rejects on a non-zero exit. */
export type ExecFile = (file: string, args: readonly string[]) => Promise<string>;

/**
 * Generous bound for `/usr/bin/security`: it blocks while macOS shows the
 * Keychain access dialog, so a short timeout would kill it under the user.
 */
export const KEYCHAIN_TIMEOUT_MS = 120_000;

const defaultExecFile: ExecFile = (file, args) =>
	new Promise((resolve, reject) => {
		execFile(file, [...args], { timeout: KEYCHAIN_TIMEOUT_MS, maxBuffer: 64 * 1024 }, (err, stdout) => {
			if (err) {
				reject(err);
			} else {
				resolve(stdout);
			}
		});
	});

/**
 * Keys read from the macOS app's Keychain entries via `/usr/bin/security`
 * (K2, opt-in). Read only: the value stays in memory, and a failure (no entry,
 * denied access dialog, not macOS) resolves `undefined` without logging the
 * output, which could contain the key.
 *
 * A key once read is kept for the life of the process, and concurrent reads of
 * the same key share one `security` call, so a tool call shows at most one
 * access dialog per key and process instead of one per read. A miss is not
 * cached: after a denied dialog the next call asks again.
 */
export function keychainKeySource(exec: ExecFile = defaultExecFile): KeySource {
	const cache = new Map<KeyName, Promise<string | undefined>>();
	const read = async (name: KeyName): Promise<string | undefined> => {
		const account = name === 'deepgram' ? API_KEY_STORAGE_KEY : ANTHROPIC_API_KEY_STORAGE_KEY;
		try {
			return usable(await exec('/usr/bin/security', ['find-generic-password', '-s', KEYCHAIN_SERVICE, '-a', account, '-w']));
		} catch {
			console.error(`[verba-mcp] no ${name} key in the Keychain (or access denied)`);
			return undefined;
		}
	};
	return (name) => {
		let pending = cache.get(name);
		if (!pending) {
			pending = read(name).then((v) => {
				if (!v) {
					cache.delete(name);
				}
				return v;
			});
			cache.set(name, pending);
		}
		return pending;
	};
}

/** Keys handed over once (K5: the macOS app writes them to the child's stdin). */
export function staticKeySource(keys: Partial<Record<KeyName, string>>): KeySource {
	return async (name) => usable(keys[name]);
}

/** Tries the sources in order; the first usable key wins. */
export function chainKeySources(...sources: KeySource[]): KeySource {
	return async (name) => {
		for (const source of sources) {
			const v = await source(name);
			if (v) {
				return v;
			}
		}
		return undefined;
	};
}

/**
 * A {@link SecretStore} for core's `DeepgramProvider`/`CleanupService` that only
 * ever reads. `store()` and `delete()` do nothing: on a 401 core deletes the
 * stored key, and without this guard one invalid-key response in verba-mcp would
 * remove the macOS app's Keychain entry.
 */
export class ReadOnlySecretStore implements SecretStore {
	constructor(private readonly source: KeySource) {}

	async get(key: string): Promise<string | undefined> {
		const name = STORAGE_KEYS[key];
		return name ? this.source(name) : undefined;
	}

	async store(key: string, _value: string): Promise<void> {
		console.error(`[verba-mcp] ignoring store of ${key}: verba-mcp never writes keys`);
	}

	async delete(key: string): Promise<void> {
		console.error(`[verba-mcp] ignoring delete of ${key}: verba-mcp never deletes keys`);
	}
}

/** Error for a missing key; never contains a key value. */
export function missingKeyMessage(name: KeyName): string {
	const label = name === 'deepgram' ? 'Deepgram' : 'Anthropic';
	return `${label} API key not configured for verba-mcp: set ${ENV_NAMES[name][0]} (or ${ENV_NAMES[name][1]}), or start with --keychain to read the Verba app's Keychain entry.`;
}

/** Parses the single JSON line the macOS app writes to stdin (`--keys-from-stdin`). */
export function parseKeyPayload(line: string): Partial<Record<KeyName, string>> {
	let parsed: unknown;
	try {
		parsed = JSON.parse(line);
	} catch {
		throw new Error('invalid key payload on stdin (expected one JSON line)');
	}
	if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
		throw new Error('invalid key payload on stdin (expected a JSON object)');
	}
	const obj = parsed as Record<string, unknown>;
	const keys: Partial<Record<KeyName, string>> = {};
	for (const name of ['deepgram', 'anthropic'] as const) {
		const v = obj[name];
		if (typeof v === 'string' && v.trim()) {
			keys[name] = v.trim();
		}
	}
	return keys;
}

/**
 * Wraps a source and remembers every key it hands out, so tool output and error
 * texts can be scrubbed before they leave the process (defence in depth: core's
 * messages contain no keys, but an SDK error text could).
 */
export class KeyRedactor {
	private readonly seen = new Set<string>();

	wrap(source: KeySource): KeySource {
		return async (name) => {
			const v = await source(name);
			if (v) {
				this.seen.add(v);
			}
			return v;
		};
	}

	redact(text: string): string {
		let out = text;
		for (const key of this.seen) {
			out = out.split(key).join('[redacted]');
		}
		return out;
	}
}

/**
 * Routes `console.error`/`console.warn` through `redact`, so known key values
 * never reach stderr (in the app-hosted mode: mcp.log). The stdout guard sends
 * every other console method through `console.error`, so this covers them too.
 */
export function redactConsole(redact: (text: string) => string, target: Pick<Console, 'error' | 'warn'> = console): void {
	for (const method of ['error', 'warn'] as const) {
		const original = target[method].bind(target);
		target[method] = (...args: unknown[]): void => original(redact(format(...args)));
	}
}
