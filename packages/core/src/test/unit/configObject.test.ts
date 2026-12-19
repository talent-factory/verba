import * as assert from 'assert';

import { cleanupContextFor, ObjectConfigProvider } from '../../configObject';
import { resolveConfig } from '../../config';

suite('ObjectConfigProvider', () => {
	test('resolves dotted keys by walking the object', () => {
		const p = new ObjectConfigProvider({ transcription: { language: 'de' }, mcp: { port: 7400 } });
		assert.strictEqual(p.get('transcription.language', 'x'), 'de');
		assert.strictEqual(p.get('mcp.port', 1), 7400);
	});

	test('falls back to the default for missing or non-object paths', () => {
		const p = new ObjectConfigProvider({ a: 'str', b: { c: undefined } });
		assert.strictEqual(p.get('missing', 'def'), 'def');
		assert.strictEqual(p.get('a.b', 'def'), 'def');
		assert.strictEqual(p.get('b.c', 'def'), 'def');
	});

	test('does not walk inherited properties', () => {
		const p = new ObjectConfigProvider({});
		assert.strictEqual(p.get('toString', 'def'), 'def');
		assert.strictEqual(p.get('__proto__.x', 'def'), 'def');
	});
});

suite('cleanupContextFor', () => {
	test('injects the active template prompt and keeps the given context', () => {
		const cfg = resolveConfig(new ObjectConfigProvider({}));
		const ctx = cleanupContextFor(cfg, { selectedText: 'sel' });
		assert.strictEqual(ctx.templatePrompt, cfg.activeTemplate.prompt);
		assert.strictEqual(ctx.selectedText, 'sel');
		assert.strictEqual(ctx.detectedLanguage, undefined);
	});

	test('pins a fixed cleanup language and honours a template override', () => {
		const cfg = resolveConfig(new ObjectConfigProvider({ language: 'en' }));
		const override = { name: 'X', prompt: 'P', outputLanguage: 'fr' };
		const ctx = cleanupContextFor(cfg, undefined, override);
		assert.strictEqual(ctx.templatePrompt, 'P');
		assert.strictEqual(ctx.detectedLanguage, 'en');
		assert.strictEqual(ctx.outputLanguage, 'fr');
	});
});
