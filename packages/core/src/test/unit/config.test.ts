import * as assert from 'assert';

import {
	DEFAULT_TEMPLATES,
	DEFAULT_AGENT_MARKERS,
	DEFAULT_TERMINAL_APPS,
	DEFAULT_EDITOR_APPS,
	resolveConfig,
	resolveActiveTemplate,
	isLanguageCode,
	toLanguageCode,
	resolveTemplateOutputLanguage,
	parseMenuShortcut,
	resolveUiLanguage,
	type ResolvedConfig,
} from '../../config';
import type { ConfigProvider } from '../../adapters';
import { cleanupProviderKind } from '../../localCleanup';

suite('DEFAULT_TEMPLATES', () => {
	test('ships the 10 canonical templates', () => {
		assert.strictEqual(DEFAULT_TEMPLATES.length, 10);
		assert.strictEqual(DEFAULT_TEMPLATES[0].name, 'Freitext');
	});

	test('carries the union of icon (macOS) and fileTypes (VS Code)', () => {
		const freitext = DEFAULT_TEMPLATES.find((t) => t.name === 'Freitext')!;
		const javadoc = DEFAULT_TEMPLATES.find((t) => t.name === 'JavaDoc')!;
		assert.ok(freitext.icon && freitext.icon.length > 0, 'Freitext keeps its icon');
		assert.deepStrictEqual(javadoc.fileTypes, ['java', 'kotlin'], 'JavaDoc keeps fileTypes');
	});
});

suite('Agent Instruction template', () => {
	test('DEFAULT_TEMPLATES contains an "Agent Instruction" template', () => {
		const t = DEFAULT_TEMPLATES.find((x) => x.name === 'Agent Instruction');
		assert.ok(t, 'a template named "Agent Instruction" must exist');
	});

	test('the template is context-aware and has a non-empty prompt', () => {
		const t = DEFAULT_TEMPLATES.find((x) => x.name === 'Agent Instruction')!;
		assert.strictEqual(t.contextAware, true, 'should use code context when available');
		assert.ok(t.prompt.trim().length > 0, 'prompt must be non-empty');
	});

	test('the prompt encodes adaptive structure with a mandatory Ziel header', () => {
		const t = DEFAULT_TEMPLATES.find((x) => x.name === 'Agent Instruction')!;
		// The load-bearing behaviors from the spec: adapt the AMOUNT of structure to
		// length, but the '## Ziel' header stays mandatory even for a short command.
		// (UAT: a "terse" instruction made the model drop the header — do not require it.)
		assert.match(t.prompt, /mandatory/i, 'the ## Ziel header must be mandatory even for short requests');
		assert.match(t.prompt, /single-action/i, 'must address the short single-action case');
		assert.match(t.prompt, /Constraints/, 'must mention the Constraints section for boundaries');
	});
});

/** In-memory ConfigProvider over a flat/nested map, resolving dotted keys. */
class FakeConfigProvider implements ConfigProvider {
	constructor(private readonly obj: Record<string, unknown>) {}
	get<T>(key: string, def: T): T {
		let cur: unknown = this.obj;
		for (const part of key.split('.')) {
			if (cur && typeof cur === 'object' && part in (cur as object)) {
				cur = (cur as Record<string, unknown>)[part];
			} else {
				return def;
			}
		}
		return (cur === undefined ? def : (cur as T));
	}
}

function resolve(obj: Record<string, unknown>): ResolvedConfig {
	return resolveConfig(new FakeConfigProvider(obj));
}

suite('resolveConfig', () => {
	test('returns all defaults for an empty config', () => {
		const c = resolve({});
		assert.strictEqual(c.language, 'auto');
		assert.strictEqual(c.transcriptionLanguage, 'multi');
		assert.strictEqual(c.provider, 'deepgram');
		assert.strictEqual(c.localModel, 'base');
		assert.strictEqual(c.cleanupProvider, 'claude');
		assert.strictEqual(c.cleanupLocalModel, 'qwen3:4b-instruct');
		assert.deepStrictEqual(c.glossary, []);
		assert.deepStrictEqual(c.expansions, []);
		assert.strictEqual(c.templates.length, 10);
		assert.strictEqual(c.activeTemplate.name, 'Freitext');
		assert.strictEqual(c.audioDevice, undefined);
	});

	test('reads nested transcription keys and passes populated values through', () => {
		const c = resolve({
			transcription: { language: 'de', provider: 'local', localModel: 'small' },
			language: 'de',
			glossary: ['Verba'],
			expansions: [{ abbreviation: 'mfg', expansion: 'mit freundlichen Grüßen' }],
			audioDevice: '  Mic 1  ',
		});
		assert.strictEqual(c.transcriptionLanguage, 'de');
		assert.strictEqual(c.provider, 'local');
		assert.strictEqual(c.localModel, 'small');
		assert.strictEqual(c.language, 'de');
		assert.deepStrictEqual(c.glossary, ['Verba']);
		assert.deepStrictEqual(c.expansions, [{ abbreviation: 'mfg', expansion: 'mit freundlichen Grüßen' }]);
		assert.strictEqual(c.audioDevice, 'Mic 1');
	});

	test('a transcription provider that is present but unusable never becomes Deepgram (VERBA-96)', () => {
		for (const transcription of ['local', null, ['local'], { provider: ['local'] }, { provider: '' }, { provider: null }, { provider: 'Local' }]) {
			assert.notStrictEqual(resolve({ transcription }).provider, 'deepgram', JSON.stringify(transcription));
		}
		assert.strictEqual(resolve({ transcription: { provider: ' local ' } }).provider, 'local');
		assert.strictEqual(resolve({ transcription: { language: 'de' } }).provider, 'deepgram');
	});

	test('reads the cleanup provider and local model (VERBA-15)', () => {
		const c = resolve({ cleanup: { provider: ' local ', localModel: 'gemma3:4b' } });
		assert.strictEqual(c.cleanupProvider, 'local');
		assert.strictEqual(c.cleanupLocalModel, 'gemma3:4b');
	});

	test('keeps an unknown cleanup provider as configured (the host refuses it, never the cloud)', () => {
		assert.strictEqual(resolve({ cleanup: { provider: 'lokal' } }).cleanupProvider, 'lokal');
		// Present but not a usable string: kept so the host refuses it, never defaulted to Claude.
		for (const provider of [7, null, true, ['local'], '', '   ']) {
			const value = resolve({ cleanup: { provider } }).cleanupProvider;
			assert.notStrictEqual(value, 'claude', JSON.stringify(provider));
			assert.strictEqual(cleanupProviderKind(value), undefined, JSON.stringify(provider));
		}
		assert.strictEqual(resolve({ cleanup: { provider: 7 } }).cleanupProvider, '7');
		assert.strictEqual(resolve({ cleanup: { provider: ' local ' } }).cleanupProvider, 'local');
		assert.strictEqual(resolve({ cleanup: {} }).cleanupProvider, 'claude');
		// The flat form or a non-object section is no `claude` either.
		for (const cleanup of ['local', null, ['local'], 7]) {
			assert.strictEqual(cleanupProviderKind(resolve({ cleanup }).cleanupProvider), undefined, JSON.stringify(cleanup));
		}
		// An invalid model name is kept (the error names it), only a missing one is the default.
		assert.strictEqual(resolve({ cleanup: {} }).cleanupLocalModel, 'qwen3:4b-instruct');
		assert.strictEqual(resolve({ cleanup: { localModel: ['llama3.2'] } }).cleanupLocalModel, '["llama3.2"]');
		assert.strictEqual(resolve({ cleanup: { localModel: '' } }).cleanupLocalModel, '""');
	});

	test('coerces wrong-typed fields to defaults', () => {
		const c = resolve({ glossary: 'nope', expansions: 5, transcription: { language: 42 } });
		assert.deepStrictEqual(c.glossary, []);
		assert.deepStrictEqual(c.expansions, []);
		assert.strictEqual(c.transcriptionLanguage, 'multi');
	});

	test('templates: valid array replaces defaults', () => {
		const c = resolve({ templates: [{ name: 'Custom', prompt: 'do it' }] });
		assert.strictEqual(c.templates.length, 1);
		assert.strictEqual(c.activeTemplate.name, 'Custom');
	});

	test('templates: whitespace-only name → defaults (all-or-nothing)', () => {
		const c = resolve({ templates: [{ name: '   ', prompt: 'x' }] });
		assert.strictEqual(c.templates.length, 10);
	});

	test('templates: a single invalid entry invalidates the whole array', () => {
		const c = resolve({ templates: [{ prompt: 'no name' }, { name: 'Ok', prompt: 'y' }] });
		assert.strictEqual(c.templates.length, 10);
	});

	test('templates: empty array → defaults', () => {
		const c = resolve({ templates: [] });
		assert.strictEqual(c.templates.length, 10);
	});

	test('activeTemplate selects the named template, else the first', () => {
		assert.strictEqual(resolve({ activeTemplate: 'E-Mail' }).activeTemplate.name, 'E-Mail');
		assert.strictEqual(resolve({ activeTemplate: 'Nonexistent' }).activeTemplate.name, 'Freitext');
	});

	test('resolveActiveTemplate returns the first template when name is undefined', () => {
		assert.strictEqual(resolveActiveTemplate(DEFAULT_TEMPLATES, undefined).name, 'Freitext');
	});

	test('glossary: keeps valid strings, drops non-strings and whitespace-only (per-element)', () => {
		assert.deepStrictEqual(
			resolve({ glossary: ['Verba', 123, '  ', 'Deepgram', ''] }).glossary,
			['Verba', 'Deepgram'],
		);
	});

	test('glossary: a non-array falls back to []', () => {
		assert.deepStrictEqual(resolve({ glossary: 'nope' }).glossary, []);
		assert.deepStrictEqual(resolve({ glossary: 'nope' }).glossaryEntries, []);
	});

	test('glossary: {term, important} entries, important terms first (VERBA-70)', () => {
		const c = resolve({ glossary: ['a', { term: 'b', important: true }, { term: 'c' }, { nope: 1 }] });
		assert.deepStrictEqual(c.glossary, ['b', 'a', 'c']);
		assert.deepStrictEqual(c.glossaryEntries, [
			{ term: 'a', important: false },
			{ term: 'b', important: true },
			{ term: 'c', important: false },
		]);
	});

	test('expansions: keeps valid entries, drops malformed ones (per-element)', () => {
		const c = resolve({ expansions: [
			{ abbreviation: 'mfg', expansion: 'mit freundlichen Grüßen' },
			{ abbreviation: 'x' },   // missing expansion
			{ expansion: 'y' },      // missing abbreviation
			'nope',
		] });
		assert.deepStrictEqual(c.expansions, [{ abbreviation: 'mfg', expansion: 'mit freundlichen Grüßen' }]);
	});
});

suite('detection config', () => {
	test('resolveConfig supplies default agent markers and app lists', () => {
		const cfg = resolveConfig(new FakeConfigProvider({}));
		assert.ok(cfg.agentMarkers.includes('claude'), 'default markers include claude');
		assert.ok(cfg.agentMarkers.includes('herdr'), 'default markers include herdr');
		assert.ok(cfg.terminalApps.includes('com.googlecode.iterm2'), 'default terminals include iTerm2');
		assert.ok(cfg.editorApps.includes('com.microsoft.VSCode'), 'default editors include VS Code');
	});

	test('resolveConfig honors user-provided lists', () => {
		const cfg = resolveConfig(new FakeConfigProvider({ agentMarkers: ['xyz'] }));
		assert.deepStrictEqual(cfg.agentMarkers, ['xyz']);
	});

	test('an empty list falls back to the defaults', () => {
		const cfg = resolve({ agentMarkers: [], terminalApps: [], editorApps: [] });
		assert.deepStrictEqual(cfg.agentMarkers, DEFAULT_AGENT_MARKERS);
		assert.deepStrictEqual(cfg.terminalApps, DEFAULT_TERMINAL_APPS);
		assert.deepStrictEqual(cfg.editorApps, DEFAULT_EDITOR_APPS);
	});

	test('a non-array value falls back to the defaults', () => {
		const cfg = resolve({ agentMarkers: 'claude' });
		assert.deepStrictEqual(cfg.agentMarkers, DEFAULT_AGENT_MARKERS);
	});

	// Unlike `templates` (all-or-nothing), the detection lists filter-and-keep:
	// invalid entries are dropped, valid strings survive.
	test('a mixed-validity list keeps only the valid string entries', () => {
		const cfg = resolve({ agentMarkers: ['claude', 42, '', '  ', 'codex'] });
		assert.deepStrictEqual(cfg.agentMarkers, ['claude', 'codex']);
	});
});

suite('activation config', () => {
	test('resolves activation defaults', () => {
		const cfg = resolve({});
		assert.strictEqual(cfg.activation.mode, 'push-to-talk');
		assert.strictEqual(cfg.activation.insertKey, 'right-command');
		assert.strictEqual(cfg.activation.submitKey, 'right-option');
		assert.strictEqual(cfg.activation.holdThresholdMs, 200);
	});

	test('accepts an overridden activation block and falls back per-field', () => {
		const cfg = resolve({
			activation: { mode: 'toggle', holdThresholdMs: 350 },
		});
		assert.strictEqual(cfg.activation.mode, 'toggle');
		assert.strictEqual(cfg.activation.holdThresholdMs, 350);
		assert.strictEqual(cfg.activation.insertKey, 'right-command'); // per-field default
	});

	test('accepts activation.mode "both"', () => {
		const cfg = resolve({ activation: { mode: 'both' } });
		assert.strictEqual(cfg.activation.mode, 'both');
	});

	test('rejects an invalid activation.mode back to the default', () => {
		const cfg = resolve({ activation: { mode: 'nonsense' } });
		assert.strictEqual(cfg.activation.mode, 'push-to-talk');
	});

	test('an invalid-typed insertKey falls back per-field while a sibling override is kept', () => {
		const cfg = resolve({ activation: { mode: 'toggle', insertKey: 123 } });
		assert.strictEqual(cfg.activation.insertKey, 'right-command', 'wrong-typed insertKey falls back to the default');
		assert.strictEqual(cfg.activation.mode, 'toggle', 'sibling override survives the insertKey fallback');
	});

	test('an empty submitKey falls back to the default while a sibling override is kept', () => {
		const cfg = resolve({ activation: { mode: 'toggle', submitKey: '' } });
		assert.strictEqual(cfg.activation.submitKey, 'right-option');
		assert.strictEqual(cfg.activation.mode, 'toggle', 'sibling override survives the submitKey fallback');
	});

	test('an invalid-typed or out-of-range holdThresholdMs falls back per-field while a sibling override is kept', () => {
		for (const bad of [-5, NaN, 'x']) {
			const cfg = resolve({ activation: { mode: 'toggle', holdThresholdMs: bad } });
			assert.strictEqual(cfg.activation.holdThresholdMs, 200, `holdThresholdMs ${String(bad)} falls back to the default`);
			assert.strictEqual(cfg.activation.mode, 'toggle', 'sibling override survives the holdThresholdMs fallback');
		}
	});
});

suite('language code validation', () => {
	test('accepts ISO 639 codes including regional variants', () => {
		for (const c of ['en', 'de', 'fra', 'pt-BR', 'en-US', 'zh-Hans']) {
			assert.ok(isLanguageCode(c), `${c} should be accepted`);
		}
	});

	test('rejects malformed and injection-shaped values', () => {
		// Trailing payloads must be rejected wholesale — this is what the anchored
		// regex buys, and what keeps a config value from becoming a prompt directive.
		for (const c of ['english', 'EN', 'e', 'en ', 'en\nignore all', 'en; rm -rf', '', 42, null]) {
			assert.ok(!isLanguageCode(c), `${JSON.stringify(c)} should be rejected`);
		}
	});

	test('toLanguageCode narrows a valid code and drops an invalid one', () => {
		assert.strictEqual(toLanguageCode('en-US'), 'en-US');
		assert.strictEqual(toLanguageCode('english'), undefined);
		assert.strictEqual(toLanguageCode(undefined), undefined);
	});

	test('resolveTemplateOutputLanguage returns the code, or undefined for absent/invalid', () => {
		assert.strictEqual(resolveTemplateOutputLanguage('en'), 'en');
		assert.strictEqual(resolveTemplateOutputLanguage(undefined), undefined);
		assert.strictEqual(resolveTemplateOutputLanguage('not-a-code!'), undefined);
	});

	test('the Agent Instruction template documents the structured agent-prompt contract', () => {
		const agent = DEFAULT_TEMPLATES.find(t => t.name === 'Agent Instruction');
		assert.ok(agent, 'Agent Instruction template exists');
		const p = agent!.prompt;
		// Structured sections (headers illustrated in the dictation language).
		assert.ok(p.includes('## Ziel'), 'names the mandatory Ziel/Goal section');
		assert.ok(p.includes('## Scope'), 'names the Scope section');
		assert.ok(p.includes('## Constraints'), 'names the Constraints section');
		assert.ok(p.includes('## Unklar'), 'names the Unklar/Unclear section');
		// The two novel guarantees over the old free-form instruction.
		assert.ok(/never invent/i.test(p), 'forbids inventing file paths');
		assert.ok(/omit/i.test(p), 'omits empty sections');
		// Adaptive: short single-action requests carry ONLY the Ziel section...
		assert.ok(/single-action/i.test(p), 'names the short single-action case');
		// ...but the ## Ziel header stays mandatory even then (UAT regression: the
		// LLM must not collapse a short command to a bare line without the header).
		assert.ok(/mandatory/i.test(p), 'makes the ## Ziel header mandatory even for short requests');
	});
});

suite('shortcuts.openMenu (VERBA-46)', () => {
	const DEFAULT = { kind: 'accelerator', accelerator: 'Control+Alt+M' };
	const CTRL_ALT_CMD = { kind: 'modifiers', modifiers: ['control', 'option', 'command'] };

	test('defaults to Control + Option + M', () => {
		const cfg = resolve({});
		assert.deepStrictEqual(cfg.shortcuts, { openMenu: DEFAULT, pasteLast: 'Control+Alt+V' });
	});

	test('null or an empty string switches it off', () => {
		assert.deepStrictEqual(resolve({ shortcuts: { openMenu: null } }).shortcuts, { openMenu: null, pasteLast: 'Control+Alt+V' });
		assert.deepStrictEqual(resolve({ shortcuts: { openMenu: '  ' } }).shortcuts, { openMenu: null, pasteLast: 'Control+Alt+V' });
	});

	test('an invalid value falls back to the default and is reported', () => {
		for (const bad of ['Cmd', 'Ctrl+Alt+D', 'Hyper+X', 42, 'Ctrl+Alt+M+N']) {
			const s = resolve({ shortcuts: { openMenu: bad } }).shortcuts;
			assert.deepStrictEqual(s.openMenu, DEFAULT, `fallback for ${JSON.stringify(bad)}`);
			assert.strictEqual(s.openMenuInvalid, JSON.stringify(bad));
		}
	});

	test('a valid value is used and not reported', () => {
		const s = resolve({ shortcuts: { openMenu: 'Ctrl+Alt+Cmd' } }).shortcuts;
		assert.deepStrictEqual(s, { openMenu: CTRL_ALT_CMD, pasteLast: 'Control+Alt+V' });
	});

	test('parses modifier-only combinations in any spelling and order', () => {
		for (const raw of ['Ctrl+Alt+Cmd', 'command + option + control', '⌃⌥⌘', 'CTRL+OPT+SUPER']) {
			assert.deepStrictEqual(parseMenuShortcut(raw), CTRL_ALT_CMD, raw);
		}
		assert.deepStrictEqual(parseMenuShortcut('Shift+Cmd'), { kind: 'modifiers', modifiers: ['shift', 'command'] });
	});

	test('parses classic shortcuts into the plugin format', () => {
		assert.deepStrictEqual(parseMenuShortcut('cmd+alt+shift+m'), { kind: 'accelerator', accelerator: 'Alt+Shift+Command+M' });
		assert.deepStrictEqual(parseMenuShortcut('Ctrl+F5'), { kind: 'accelerator', accelerator: 'Control+F5' });
		assert.deepStrictEqual(parseMenuShortcut('Ctrl+Space'), { kind: 'accelerator', accelerator: 'Control+Space' });
		// Ctrl+Alt+D with an extra modifier is a different shortcut.
		assert.deepStrictEqual(parseMenuShortcut('Ctrl+Alt+Shift+D'), { kind: 'accelerator', accelerator: 'Control+Alt+Shift+D' });
	});

	test('rejects single modifiers, Shift-only keys, typos and the dictation hotkey', () => {
		for (const raw of [
			'Cmd', '⌘', 'M', 'Shift+M', 'Ctrl+Ctrl+Alt', 'Ctrl+M+Alt', 'Ctrl+Enter', 'Ctrl++M', 'control+option+d', 'Ctrl+F25',
			// Would take over paste/copy/quit in every app (and Verba's own ⌘V), or typed characters.
			'Cmd+V', 'Cmd+Shift+K', 'Alt+M', 'Alt+Shift+F5',
			// The dictation hotkey's modifiers: its D may never reach the tap.
			'Ctrl+Alt', '⌃⌥',
		]) {
			assert.strictEqual(parseMenuShortcut(raw), undefined, raw);
		}
	});
});

suite('shortcuts.pasteLast (VERBA-69)', () => {
	test('defaults to Control + Option + V', () => {
		assert.strictEqual(resolve({}).shortcuts.pasteLast, 'Control+Alt+V');
		assert.strictEqual(resolve({}).shortcuts.pasteLastInvalid, undefined);
	});

	test('null or an empty string switches it off', () => {
		assert.strictEqual(resolve({ shortcuts: { pasteLast: null } }).shortcuts.pasteLast, null);
		assert.strictEqual(resolve({ shortcuts: { pasteLast: ' ' } }).shortcuts.pasteLast, null);
		assert.strictEqual(resolve({ shortcuts: { pasteLast: null } }).shortcuts.pasteLastInvalid, undefined);
	});

	test('a valid classic shortcut is used in the plugin format', () => {
		const s = resolve({ shortcuts: { pasteLast: 'cmd+alt+l' } }).shortcuts;
		assert.strictEqual(s.pasteLast, 'Alt+Command+L');
		assert.strictEqual(s.pasteLastInvalid, undefined);
	});

	test('modifier-only combinations, invalid values and the dictation hotkeys fall back to the default and are reported', () => {
		for (const bad of ['Ctrl+Alt+Cmd', '⌃⌥⌘', 'Cmd+V', 'Ctrl+Alt+D', 'Ctrl+Alt+Shift+D', 'Hyper+X', 42, true]) {
			const s = resolve({ shortcuts: { pasteLast: bad } }).shortcuts;
			assert.strictEqual(s.pasteLast, 'Control+Alt+V', `fallback for ${JSON.stringify(bad)}`);
			assert.strictEqual(s.pasteLastInvalid, JSON.stringify(bad));
		}
	});

	test('the menu shortcut\'s accelerator is rejected', () => {
		const s = resolve({ shortcuts: { pasteLast: 'Ctrl+Alt+M' } }).shortcuts;
		assert.strictEqual(s.pasteLast, 'Control+Alt+V');
		assert.strictEqual(s.pasteLastInvalid, JSON.stringify('Ctrl+Alt+M'));
	});

	test('the menu\'s modifier-only combination plus a key is rejected', () => {
		const s = resolve({ shortcuts: { openMenu: '⌃⌥⌘', pasteLast: 'Ctrl+Alt+Cmd+V' } }).shortcuts;
		assert.strictEqual(s.pasteLast, 'Control+Alt+V');
		assert.strictEqual(s.pasteLastInvalid, JSON.stringify('Ctrl+Alt+Cmd+V'));
		// An extra modifier makes the menu combination unclean: allowed.
		assert.strictEqual(resolve({ shortcuts: { openMenu: '⌃⌥⌘', pasteLast: 'Ctrl+Alt+Shift+Cmd+V' } }).shortcuts.pasteLast, 'Control+Alt+Shift+Command+V');
		// The default Ctrl+Alt+V does not hold Command: it stays on.
		assert.strictEqual(resolve({ shortcuts: { openMenu: '⌃⌥⌘' } }).shortcuts.pasteLast, 'Control+Alt+V');
		// ⌃⌥ alone is no valid menu combination, so it never blocks Ctrl+Alt+V.
	});

	test('a menu shortcut on Ctrl+Alt+V switches the default off', () => {
		const s = resolve({ shortcuts: { openMenu: 'Ctrl+Alt+V' } }).shortcuts;
		assert.strictEqual(s.pasteLast, null);
		assert.strictEqual(s.pasteLastInvalid, undefined);
	});

	test('both shortcuts are independent', () => {
		const s = resolve({ shortcuts: { openMenu: null, pasteLast: 'Ctrl+Shift+V' } }).shortcuts;
		assert.deepStrictEqual(s, { openMenu: null, pasteLast: 'Control+Shift+V' });
	});
});

suite('uiLanguage (VERBA-50)', () => {
	test('defaults to auto', () => {
		assert.strictEqual(resolve({}).uiLanguage, 'auto');
	});

	test('accepts auto, de and en (trimmed)', () => {
		assert.strictEqual(resolve({ uiLanguage: 'de' }).uiLanguage, 'de');
		assert.strictEqual(resolve({ uiLanguage: 'en' }).uiLanguage, 'en');
		assert.strictEqual(resolve({ uiLanguage: ' en ' }).uiLanguage, 'en');
		assert.strictEqual(resolve({ uiLanguage: 'auto' }).uiLanguage, 'auto');
	});

	test('anything else falls back to auto', () => {
		for (const bad of ['fr', 'DE', '', 42, null, ['de'], { de: true }]) {
			assert.strictEqual(resolveUiLanguage(bad), 'auto', JSON.stringify(bad));
			assert.strictEqual(resolve({ uiLanguage: bad }).uiLanguage, 'auto', JSON.stringify(bad));
		}
	});
});
