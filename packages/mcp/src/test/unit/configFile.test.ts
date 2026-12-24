import * as assert from 'assert';
import * as path from 'node:path';

import { configDir, configPath, loadVerbaConfig } from '../../configFile';

const enoent = async (): Promise<string> => { throw Object.assign(new Error('nope'), { code: 'ENOENT' }); };

suite('configPath', () => {
	test('uses XDG_CONFIG_HOME when set and non-empty', () => {
		assert.strictEqual(configPath({ XDG_CONFIG_HOME: '/x' }, '/home/u'), path.join('/x', 'verba', 'config.json'));
	});

	test('falls back to ~/.config when XDG_CONFIG_HOME is blank or unset', () => {
		assert.strictEqual(configDir({ XDG_CONFIG_HOME: '  ' }, '/home/u'), path.join('/home/u', '.config', 'verba'));
		assert.strictEqual(configDir({}, '/home/u'), path.join('/home/u', '.config', 'verba'));
	});
});

suite('loadVerbaConfig', () => {
	test('dropped expansions are a warning with their number, never their content (VERBA-94)', async () => {
		const r = await loadVerbaConfig('/x/config.json', async () => JSON.stringify({ expansions: [{ abbreviation: 'agb', expansion: 'SECRET'.repeat(100) }] }));
		assert.deepStrictEqual(r.config.expansions, []);
		assert.match(r.warnings.join(), /^1 expansion\(s\) in config\.json/);
		assert.ok(!r.warnings.join().includes('SECRET'));
	});

	test('a missing file means defaults without warnings, history off', async () => {
		const r = await loadVerbaConfig('/none/config.json', enoent);
		assert.deepStrictEqual(r.warnings, []);
		assert.strictEqual(r.config.provider, 'deepgram');
		assert.strictEqual(r.mcp.exposeHistory, false);
	});

	test('broken JSON means defaults plus a warning, and history stays off', async () => {
		const r = await loadVerbaConfig('/c.json', async () => '{"mcp": {"exposeHistory": true},');
		assert.strictEqual(r.warnings.length, 1);
		assert.match(r.warnings[0], /invalid JSON/);
		assert.strictEqual(r.mcp.exposeHistory, false);
		// VERBA-15: never the Claude default for a file that may have said `local`.
		assert.strictEqual(r.config.cleanupProvider, '');
		assert.strictEqual(r.config.provider, '');
	});

	test('a non-object is treated like a broken file', async () => {
		const r = await loadVerbaConfig('/c.json', async () => '[1,2]');
		assert.strictEqual(r.warnings.length, 1);
	});

	test('reads glossary, templates and the mcp section', async () => {
		const r = await loadVerbaConfig('/c.json', async () => JSON.stringify({
			glossary: ['Verba'],
			activeTemplate: 'Commit Message',
			mcp: { exposeHistory: true, port: 7400 },
		}));
		assert.deepStrictEqual(r.config.glossary, ['Verba']);
		assert.strictEqual(r.mcp.exposeHistory, true);
		assert.strictEqual(r.mcp.port, 7400);
	});

	test('only a literal true enables the history; a bad port is ignored with a warning', async () => {
		const r = await loadVerbaConfig('/c.json', async () => JSON.stringify({ mcp: { exposeHistory: 'yes', port: 80 } }));
		assert.strictEqual(r.mcp.exposeHistory, false);
		assert.strictEqual(r.mcp.port, undefined);
		assert.match(r.warnings.join(), /mcp.port/);
	});
});
