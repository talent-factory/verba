import * as assert from 'assert';

import { ANTHROPIC_API_KEY_STORAGE_KEY, API_KEY_STORAGE_KEY } from '@verba/core';

import {
	chainKeySources,
	envKeySource,
	keychainKeySource,
	redactConsole,
	KeyRedactor,
	missingKeyMessage,
	parseKeyPayload,
	ReadOnlySecretStore,
	staticKeySource,
	type KeySource,
} from '../../secrets';

suite('envKeySource', () => {
	test('prefers the VERBA_-prefixed name over the SDK name', async () => {
		const src = envKeySource({ VERBA_DEEPGRAM_API_KEY: 'v', DEEPGRAM_API_KEY: 's' });
		assert.strictEqual(await src('deepgram'), 'v');
	});

	test('falls back to the SDK name and trims', async () => {
		const src = envKeySource({ ANTHROPIC_API_KEY: '  a-key  ' });
		assert.strictEqual(await src('anthropic'), 'a-key');
	});

	test('ignores blank values', async () => {
		const src = envKeySource({ VERBA_DEEPGRAM_API_KEY: '   ', DEEPGRAM_API_KEY: '' });
		assert.strictEqual(await src('deepgram'), undefined);
	});
});

suite('keychainKeySource', () => {
	test('reads the app entry via security without a shell', async () => {
		const calls: [string, readonly string[]][] = [];
		const src = keychainKeySource(async (file, args) => {
			calls.push([file, args]);
			return 'kc-key\n';
		});
		assert.strictEqual(await src('anthropic'), 'kc-key');
		assert.deepStrictEqual(calls, [[
			'/usr/bin/security',
			['find-generic-password', '-s', 'ch.talent-factory.verba', '-a', ANTHROPIC_API_KEY_STORAGE_KEY, '-w'],
		]]);
	});

	test('a failing security call resolves undefined and logs no output', async () => {
		const logged: string[] = [];
		const orig = console.error;
		console.error = (...a: unknown[]) => { logged.push(a.join(' ')); };
		try {
			const src = keychainKeySource(async () => { throw Object.assign(new Error('secret-ish output'), { code: 44 }); });
			assert.strictEqual(await src('deepgram'), undefined);
		} finally {
			console.error = orig;
		}
		assert.ok(!logged.join('\n').includes('secret-ish'), 'the error text is not logged');
	});

	test('a key read once is cached; concurrent reads share one security call', async () => {
		let calls = 0;
		const src = keychainKeySource(async () => { calls += 1; return 'kc-key'; });
		const [a, b] = await Promise.all([src('deepgram'), src('deepgram')]);
		assert.strictEqual(a, 'kc-key');
		assert.strictEqual(b, 'kc-key');
		assert.strictEqual(await src('deepgram'), 'kc-key');
		assert.strictEqual(calls, 1);
	});

	test('a miss is not cached, so a later call asks again', async () => {
		let calls = 0;
		const orig = console.error;
		console.error = () => {};
		try {
			const src = keychainKeySource(async () => {
				calls += 1;
				if (calls === 1) {
					throw new Error('denied');
				}
				return 'kc-key';
			});
			assert.strictEqual(await src('anthropic'), undefined);
			assert.strictEqual(await src('anthropic'), 'kc-key');
		} finally {
			console.error = orig;
		}
		assert.strictEqual(calls, 2);
	});
});

suite('chainKeySources', () => {
	test('the first usable key wins; later sources are not asked', async () => {
		let asked = false;
		const later: KeySource = async () => { asked = true; return 'later'; };
		const src = chainKeySources(staticKeySource({ deepgram: 'first' }), later);
		assert.strictEqual(await src('deepgram'), 'first');
		assert.strictEqual(asked, false);
		assert.strictEqual(await src('anthropic'), 'later');
	});
});

suite('ReadOnlySecretStore', () => {
	const silence = <T>(fn: () => Promise<T>): Promise<T> => {
		const orig = console.error;
		console.error = () => {};
		return fn().finally(() => { console.error = orig; });
	};

	test('maps core storage keys to key names', async () => {
		const store = new ReadOnlySecretStore(staticKeySource({ deepgram: 'd', anthropic: 'a' }));
		assert.strictEqual(await store.get(API_KEY_STORAGE_KEY), 'd');
		assert.strictEqual(await store.get(ANTHROPIC_API_KEY_STORAGE_KEY), 'a');
		assert.strictEqual(await store.get('something-else'), undefined);
	});

	test('store() and delete() change nothing (a 401 must not remove the app key)', async () => {
		let reads = 0;
		const source: KeySource = async () => { reads++; return 'kept'; };
		const store = new ReadOnlySecretStore(source);
		await silence(() => store.delete(API_KEY_STORAGE_KEY));
		await silence(() => store.store(API_KEY_STORAGE_KEY, 'new'));
		assert.strictEqual(reads, 0, 'neither call touches the source');
		assert.strictEqual(await store.get(API_KEY_STORAGE_KEY), 'kept');
	});
});

suite('parseKeyPayload', () => {
	test('reads both keys and trims them', () => {
		assert.deepStrictEqual(parseKeyPayload('{"deepgram":" d ","anthropic":"a"}'), { deepgram: 'd', anthropic: 'a' });
	});

	test('drops missing, blank and non-string values', () => {
		assert.deepStrictEqual(parseKeyPayload('{"deepgram":"","anthropic":42,"x":"y"}'), {});
	});

	test('invalid JSON or a non-object throws without echoing the input', () => {
		for (const bad of ['{"deepgram":"SECRET"', '["SECRET"]', '"SECRET"']) {
			assert.throws(() => parseKeyPayload(bad), (err: Error) => !err.message.includes('SECRET'));
		}
	});
});

suite('KeyRedactor / missingKeyMessage', () => {
	test('scrubs every key the wrapped source handed out', async () => {
		const r = new KeyRedactor();
		const src = r.wrap(staticKeySource({ deepgram: 'dg-123456' }));
		await src('deepgram');
		assert.strictEqual(r.redact('error with dg-123456 inside dg-123456'), 'error with [redacted] inside [redacted]');
	});

	test('the missing-key message names the env variables', () => {
		assert.match(missingKeyMessage('deepgram'), /VERBA_DEEPGRAM_API_KEY/);
		assert.match(missingKeyMessage('anthropic'), /--keychain/);
	});
});

suite('redactConsole', () => {
	test('console.error and console.warn output is scrubbed of known keys', () => {
		const out: string[] = [];
		const target = { error: (...a: unknown[]) => { out.push(a.join(' ')); }, warn: (...a: unknown[]) => { out.push(a.join(' ')); } };
		redactConsole((t) => t.split('sk-secret').join('[redacted]'), target);
		target.error('failed with %s', 'sk-secret', new Error('key sk-secret rejected'));
		target.warn({ key: 'sk-secret' });
		assert.ok(!out.join('\n').includes('sk-secret'), out.join('\n'));
		assert.strictEqual(out.length, 2);
	});
});
