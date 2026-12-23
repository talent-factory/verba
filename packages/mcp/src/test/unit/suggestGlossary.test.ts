import * as assert from 'assert';
import { execFileSync } from 'node:child_process';
import { existsSync, promises as fs, readFileSync } from 'node:fs';
import * as path from 'node:path';

import { ObjectConfigProvider, resolveConfig } from '@verba/core';

import { repoScanHost, SAFE_GIT_CONFIG } from '../../repoFiles';
import { createServer, TOOL_NAMES } from '../../server';
import { callTool, connect, REPO_ROOT, tmpDir } from '../helpers';

const git = (root: string, ...args: string[]): void => { execFileSync('git', ['-C', root, ...args], { stdio: 'ignore' }); };

async function write(root: string, files: Record<string, string>): Promise<void> {
	for (const [name, content] of Object.entries(files)) {
		await fs.mkdir(path.dirname(path.join(root, name)), { recursive: true });
		await fs.writeFile(path.join(root, name), content);
	}
}

/** Calls a tool of a server that reads real files, with `glossary` as the global terms. */
async function call(tool: string, args: Record<string, unknown>, glossary: unknown[] = []): Promise<Awaited<ReturnType<typeof callTool>>> {
	const unused = (): never => { throw new Error('unused'); };
	const client = await connect(createServer({
		version: 'test',
		loadConfig: async () => ({ config: resolveConfig(new ObjectConfigProvider({ glossary })), mcp: { exposeHistory: false }, warnings: [] }),
		readText: (file) => fs.readFile(file, 'utf-8'),
		createTranscriber: unused,
		createCleanup: unused,
		redact: (t) => t,
	}));
	return callTool(client, tool, args);
}
const suggest = (projectRoot: string, glossary?: unknown[]): ReturnType<typeof call> => call(TOOL_NAMES.suggestGlossary, { projectRoot }, glossary);

const posix = process.platform === 'win32' ? test.skip : test;

suite('verba_suggest_glossary (VERBA-96)', () => {
	let root: string;
	setup(async () => { root = await fs.realpath(await tmpDir()); });
	teardown(async () => { await fs.rm(root, { recursive: true, force: true }); });

	test('suggest, write, check: a file filled up to `free` is sent completely', async () => {
		const names = Array.from({ length: 80 }, (_, i) => `quiteLongFunctionName${i}`);
		await write(root, { 'src/a.ts': names.map(n => `function ${n}() {}`).join('\n'), '.verba-glossary.json': '[{"term": "Kept", "important": true}]' });
		git(root, 'init');
		const globals = Array.from({ length: 12 }, (_, i) => `GlobalTerm${i}`);
		const r = await suggest(root, globals);
		assert.strictEqual(r.isError, false, r.text);
		assert.strictEqual(r.json.existing, 1);
		assert.ok(r.json.free > 0 && r.json.limit < 40 && r.json.free === r.json.limit - 1, r.text);
		assert.ok(!existsSync(path.join(root, 'src/.verba-glossary.json')));
		assert.strictEqual(readFileSync(path.join(root, '.verba-glossary.json'), 'utf-8'), '[{"term": "Kept", "important": true}]', 'writes nothing');

		await write(root, { '.verba-glossary.json': JSON.stringify([{ term: 'Kept', important: true }, ...r.json.candidates.slice(0, r.json.free)]) });
		const check = (await call(TOOL_NAMES.glossary, { projectRoot: root }, globals)).json;
		assert.strictEqual(check.projectTermsSent, check.project.length);
		assert.deepStrictEqual(check.warnings, []);
		assert.strictEqual((await suggest(root, globals)).json.free, 0);
	});

	test('the description names the format, the limit and the rules', async () => {
		const client = await connect(createServer({} as never));
		const { result } = await client.call('tools/list');
		const { description } = result.tools.find((t: { name: string }) => t.name === TOOL_NAMES.suggestGlossary);
		for (const part of ['.verba-glossary.json', 'JSON array', '"important": true', 'at most 40', 'Keep existing entries', 'verba_get_glossary']) {
			assert.ok(description.includes(part), part);
		}
	});

	test('an unusable existing file is an error that forbids overwriting it', async () => {
		await write(root, { '.verba-glossary.json': '["a",]', 'a.ts': 'class OrderSaga {}' });
		const r = await suggest(root);
		assert.strictEqual(r.isError, true);
		assert.match(r.text, /do not overwrite/);
	});

	test('rejects a relative, a missing and a non-directory projectRoot', async () => {
		await write(root, { 'file': '' });
		for (const p of ['proj', path.join(root, 'nope'), path.join(root, 'file')]) {
			assert.strictEqual((await suggest(p)).isError, true, p);
		}
	});

	test('leaves out files ignored by git; without git it walks the directory', async () => {
		await write(root, {
			'a.ts': 'class TrackedOne {}', 'gen/b.ts': 'class GeneratedOne {}', '.gitignore': 'gen/\n',
			'node_modules/x/c.ts': 'class DependencyOne {}', '.hidden/d.ts': 'class HiddenOne {}',
		});
		assert.deepStrictEqual((await suggest(root)).json.candidates, ['GeneratedOne', 'TrackedOne']);
		git(root, 'init');
		assert.deepStrictEqual((await suggest(root)).json.candidates, ['TrackedOne']);
	});

	posix('follows no link out of the repository or to a secret, and does not hang on a FIFO', async () => {
		const outside = await tmpDir();
		try {
			await write(outside, { 'o.ts': 'class OutsideOne {}', 'README.md': '**OutsideTwo**' });
			await write(root, { 'a.ts': 'class InsideOne {}', '.env': '**HunterTwo**' });
			await fs.symlink(path.join(outside, 'o.ts'), path.join(root, 'link.ts'));
			await fs.symlink(outside, path.join(root, 'linkdir'));
			await fs.symlink(path.join(outside, 'README.md'), path.join(root, 'README.md'));
			await fs.symlink('.env', path.join(root, 'CLAUDE.md'));
			execFileSync('mkfifo', [path.join(root, 'package.json')]);
			git(root, 'init');
			const r = await suggest(root);
			assert.deepStrictEqual(r.json.candidates, ['InsideOne']);
			assert.match(r.json.warnings.join(), /4 files were skipped/);
		} finally {
			await fs.rm(outside, { recursive: true, force: true });
		}
	});

	test('skips a file over the size limit', async () => {
		await write(root, { 'big.ts': `class BigOne {}${' '.repeat(600 * 1024)}`, 'a.ts': 'class SmallOne {}' });
		assert.deepStrictEqual((await suggest(root)).json.candidates, ['SmallOne']);
	});

	posix('a hostile repository config runs no program', async () => {
		const marker = path.join(root, 'ran');
		await write(root, { 'a.ts': 'class InsideOne {}', 'hook.sh': `#!/bin/sh\ntouch "${marker}"\n` });
		await fs.chmod(path.join(root, 'hook.sh'), 0o755);
		git(root, 'init');
		git(root, 'config', 'core.fsmonitor', path.join(root, 'hook.sh'));
		execFileSync('git', ['-C', root, 'ls-files', '--others'], { stdio: 'ignore' });
		const works = existsSync(marker);
		await fs.rm(marker, { force: true });
		assert.deepStrictEqual((await repoScanHost(root).listFiles()).files.sort(), ['a.ts', 'hook.sh']);
		assert.strictEqual(existsSync(marker), false);
		assert.ok(works, 'without the options git runs the hook, so the check above means something');
	});

	test('SAFE_GIT_CONFIG mirrors the macOS app', () => {
		const rust = readFileSync(path.join(REPO_ROOT, 'apps/macos/src-tauri/src/context_hints.rs'), 'utf-8');
		const block = /const SAFE_GIT_CONFIG: &\[&str\] = &\[([\s\S]*?)\n\];/.exec(rust)![1].replace(/\/\/.*$/gm, '');
		assert.deepStrictEqual([...block.matchAll(/"([^"]*)"/g)].map(m => m[1]), SAFE_GIT_CONFIG);
	});
});
