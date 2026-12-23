import * as assert from 'assert';
import { execFileSync } from 'node:child_process';
import { existsSync, promises as fs, readFileSync } from 'node:fs';
import * as path from 'node:path';

import { ObjectConfigProvider, resolveConfig } from '@verba/core';

import { suggestGlossary } from '../../glossary';
import { readGlossaryText, repoScanHost, SAFE_GIT_CONFIG } from '../../repoFiles';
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
		readText: readGlossaryText,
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
			'a.ts': 'class TrackedOne {}', 'u.ts': 'class UntrackedOne {}', 'gen/b.ts': 'class GeneratedOne {}', '.gitignore': 'gen/\n',
			'node_modules/x/c.ts': 'class DependencyOne {}', '.hidden/d.ts': 'class HiddenOne {}',
		});
		assert.deepStrictEqual((await suggest(root)).json.candidates, ['GeneratedOne', 'TrackedOne', 'UntrackedOne']);
		git(root, 'init');
		git(root, 'add', 'a.ts');
		const r = await suggest(root);
		assert.deepStrictEqual([r.json.candidates, r.json.warnings], [['TrackedOne', 'UntrackedOne'], []]);

		// Git fails: the walk may include ignored files, and the agent learns so.
		await fs.writeFile(path.join(root, '.git/index'), 'broken');
		const broken = await suggest(root);
		assert.ok(broken.json.candidates.includes('GeneratedOne'));
		assert.match(broken.json.warnings.join(), /files Git ignores/);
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

	posix('a sibling directory with the same prefix is outside', async () => {
		const sibling = `${root}-private`;
		try {
			await write(sibling, { 'README.md': '**SiblingOne**' });
			await fs.symlink(path.join(sibling, 'README.md'), path.join(root, 'README.md'));
			assert.deepStrictEqual((await suggest(root)).json.candidates, []);
		} finally {
			await fs.rm(sibling, { recursive: true, force: true });
		}
	});

	posix('unreadable directories are reported, an unreadable root is an error', async function () {
		if (process.getuid?.() === 0) { this.skip(); }
		await write(root, { 'src/a.ts': 'class InsideOne {}' });
		await fs.chmod(path.join(root, 'src'), 0);
		try {
			assert.match((await suggest(root)).json.warnings.join(), /directories could not be read/);
			await fs.chmod(root, 0o311);
			assert.match((await suggest(root)).text, /cannot be listed/);
		} finally {
			await fs.chmod(root, 0o755);
			await fs.chmod(path.join(root, 'src'), 0o755);
		}
	});

	posix('a FIFO as glossary file does not hang', async () => {
		execFileSync('mkfifo', [path.join(root, '.verba-glossary.json')]);
		assert.match((await suggest(root)).text, /not a regular file.*do not overwrite/s);
	});

	test('a directory ignored by the repository above it gives a warning', async () => {
		await write(root, { '.gitignore': 'sub/\n', 'sub/a.ts': 'class InsideOne {}' });
		git(root, 'init');
		assert.match((await suggest(path.join(root, 'sub'))).json.warnings.join(), /lists no files/);
	});

	test('an inherited GIT_DIR does not redirect the listing', async () => {
		const other = await tmpDir();
		await write(root, { 'a.ts': 'class InsideOne {}' });
		git(root, 'init');
		process.env.GIT_DIR = path.join(other, 'missing');
		try {
			const r = await suggest(root);
			assert.deepStrictEqual([r.json.candidates, r.json.warnings], [['InsideOne'], []]);
		} finally {
			delete process.env.GIT_DIR;
			await fs.rm(other, { recursive: true, force: true });
		}
	});

	test('offers no global term, and reports ignored entries, a cut scan and a file over the limit', async () => {
		const long = Array.from({ length: 41 }, (_, i) => `Term${i}`);
		const r = await suggestGlossary(
			[{ term: 'GlobalOne', important: false }], '/p',
			async () => JSON.stringify([...long, 'x'.repeat(70)]),
			{ listFiles: async () => ({ files: ['a.ts'], truncated: true }), readFile: async (f) => f === 'a.ts' ? 'class GlobalOne {} class FreshOne {}' : undefined },
		);
		assert.deepStrictEqual(r.candidates, ['FreshOne']);
		const text = r.warnings.join('\n');
		for (const part of [/1 entries .* are ignored/, /41 terms, more than the limit/, /scan limit/]) { assert.match(text, part); }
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
