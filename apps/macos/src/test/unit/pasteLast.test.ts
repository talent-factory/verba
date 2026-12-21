import * as assert from 'assert';

import { resolveConfig, type ShortcutsConfig } from '@verba/core';
import { PasteLastBinding, applyShortcutBindings, type PasteLastPorts } from '../../pasteLast';
import { MenuShortcutBinding } from '../../menuShortcut';
import { ObjectConfigProvider } from '../../config/verbaConfig';
import { t } from '../../i18n';
import { useUiLanguage } from './uiLanguageHook';

function fakePorts(opts: { failRegister?: boolean; busy?: boolean; historyEnabled?: boolean; pasteFails?: boolean } = {}) {
	const calls: string[] = [];
	const warnings: string[] = [];
	const handlers = new Map<string, () => void>();
	const state = { busy: opts.busy ?? false, historyEnabled: opts.historyEnabled ?? true };
	const ports: PasteLastPorts = {
		register: async (a, onPress) => {
			calls.push(`register:${a}`);
			if (opts.failRegister) { throw new Error('taken'); }
			handlers.set(a, onPress);
		},
		unregister: async (a) => { calls.push(`unregister:${a}`); handlers.delete(a); },
		dictationBusy: () => state.busy,
		historyEnabled: () => state.historyEnabled,
		pasteLast: async () => {
			calls.push('paste');
			if (opts.pasteFails) { throw new Error('ipc'); }
			return 'pasted';
		},
		warn: (m) => { warnings.push(m); },
	};
	return { ports, calls, warnings, handlers, state };
}

const shortcuts = (raw: Record<string, unknown> | undefined): ShortcutsConfig =>
	resolveConfig(new ObjectConfigProvider(raw === undefined ? {} : { shortcuts: raw })).shortcuts;

suite('PasteLastBinding (VERBA-69)', () => {
	useUiLanguage('en');

	test('the default registers Control+Alt+V', async () => {
		const f = fakePorts();
		await new PasteLastBinding(f.ports).apply(shortcuts(undefined));
		assert.deepStrictEqual(f.calls, ['register:Control+Alt+V']);
		assert.deepStrictEqual(f.warnings, []);
	});

	test('a change re-registers only its own shortcut; null switches it off', async () => {
		const f = fakePorts();
		const b = new PasteLastBinding(f.ports);
		await b.apply(shortcuts(undefined));
		await b.apply(shortcuts(undefined)); // unchanged: no churn
		await b.apply(shortcuts({ pasteLast: 'Ctrl+Shift+V' }));
		await b.apply(shortcuts({ pasteLast: null }));
		assert.deepStrictEqual(f.calls, [
			'register:Control+Alt+V',
			'unregister:Control+Alt+V',
			'register:Control+Shift+V',
			'unregister:Control+Shift+V',
		]);
		assert.strictEqual(f.handlers.size, 0);
	});

	test('an invalid value warns once and keeps the default', async () => {
		const f = fakePorts();
		const b = new PasteLastBinding(f.ports);
		await b.apply(shortcuts({ pasteLast: 'Ctrl+Alt+Cmd' }));
		await b.apply(shortcuts({ pasteLast: 'Ctrl+Alt+Cmd' })); // e.g. a tray change re-emits config:changed
		assert.deepStrictEqual(f.calls, ['register:Control+Alt+V']);
		assert.strictEqual(f.warnings.length, 1);
		assert.ok(f.warnings[0].includes('shortcuts.pasteLast'), f.warnings[0]);
	});

	test('a taken shortcut warns and is retried on the next change', async () => {
		const f = fakePorts({ failRegister: true });
		const b = new PasteLastBinding(f.ports);
		await b.apply(shortcuts(undefined));
		assert.deepStrictEqual(f.warnings, [t('notify.pasteLastTaken', { accelerator: 'Control+Alt+V' })]);
		await b.apply(shortcuts(undefined));
		assert.deepStrictEqual(f.calls, ['register:Control+Alt+V', 'register:Control+Alt+V']);
		assert.strictEqual(f.warnings.length, 1, 'warned once per accelerator');
	});

	test('an invalid value while the menu holds Ctrl+Alt+V says the shortcut is off', async () => {
		const f = fakePorts();
		await new PasteLastBinding(f.ports).apply(shortcuts({ openMenu: 'Ctrl+Alt+V', pasteLast: 'Cmd' }));
		assert.deepStrictEqual(f.calls, []);
		assert.deepStrictEqual(f.warnings, [t('notify.pasteLastInvalidOff', { value: '"Cmd"' })]);
	});

	test('a press of the shortcut pastes the last dictation', async () => {
		const f = fakePorts();
		await new PasteLastBinding(f.ports).apply(shortcuts(undefined));
		f.handlers.get('Control+Alt+V')?.();
		await new Promise((r) => setImmediate(r));
		assert.deepStrictEqual(f.calls, ['register:Control+Alt+V', 'paste']);
	});

	test('a press while a dictation runs is ignored without a notice', async () => {
		const f = fakePorts({ busy: true });
		await new PasteLastBinding(f.ports).press();
		assert.deepStrictEqual(f.calls, []);
		assert.deepStrictEqual(f.warnings, []);
	});

	test('with the history switched off a press gives a notice and pastes nothing', async () => {
		const f = fakePorts({ historyEnabled: false });
		await new PasteLastBinding(f.ports).press();
		assert.deepStrictEqual(f.calls, []);
		assert.deepStrictEqual(f.warnings, [t('notify.pasteLastHistoryOff')]);
	});

	test('a failed native call is logged, never thrown', async () => {
		const f = fakePorts({ pasteFails: true });
		await new PasteLastBinding(f.ports).press();
		assert.deepStrictEqual(f.calls, ['paste']);
	});
});

suite('applyShortcutBindings (VERBA-69)', () => {
	useUiLanguage('en');

	/** One global-shortcut plugin for both bindings: a taken accelerator throws. */
	function sharedRegistry() {
		const owners = new Map<string, () => void>();
		const warnings: string[] = [];
		let menuOpened = 0;
		let pasted = 0;
		const tick = () => new Promise((r) => setImmediate(r));
		const register = async (a: string, onPress: () => void) => {
			await tick();
			if (owners.has(a)) { throw new Error(`${a} taken`); }
			owners.set(a, onPress);
		};
		const unregister = async (a: string) => { await tick(); owners.delete(a); };
		const menu = new MenuShortcutBinding({
			setModifiers: async () => {},
			register,
			unregister,
			openMenu: async () => { menuOpened += 1; },
			warn: (m) => { warnings.push(m); },
		});
		const paste = new PasteLastBinding({
			register,
			unregister,
			dictationBusy: () => false,
			historyEnabled: () => true,
			pasteLast: async () => { pasted += 1; },
			warn: (m) => { warnings.push(m); },
		});
		const press = async (a: string) => { owners.get(a)?.(); await tick(); };
		return { owners, warnings, menu, paste, press, menuOpened: () => menuOpened, pasted: () => pasted };
	}

	test('a key moving from paste-last to the menu ends with the menu, without a warning', async () => {
		const r = sharedRegistry();
		await applyShortcutBindings(shortcuts({ openMenu: null }), r.menu, r.paste);
		assert.deepStrictEqual([...r.owners.keys()], ['Control+Alt+V']);
		await applyShortcutBindings(shortcuts({ openMenu: 'Ctrl+Alt+V' }), r.menu, r.paste);
		assert.deepStrictEqual([...r.owners.keys()], ['Control+Alt+V']);
		await r.press('Control+Alt+V');
		assert.strictEqual(r.menuOpened(), 1);
		assert.strictEqual(r.pasted(), 0);
		assert.deepStrictEqual(r.warnings, []);
	});

	test('a key moving from the menu back to paste-last ends with paste-last', async () => {
		const r = sharedRegistry();
		await applyShortcutBindings(shortcuts({ openMenu: 'Ctrl+Alt+V' }), r.menu, r.paste);
		await applyShortcutBindings(shortcuts({ openMenu: 'Ctrl+Alt+M' }), r.menu, r.paste);
		assert.deepStrictEqual([...r.owners.keys()].sort(), ['Control+Alt+M', 'Control+Alt+V']);
		await r.press('Control+Alt+V');
		assert.strictEqual(r.pasted(), 1);
		assert.strictEqual(r.menuOpened(), 0);
		assert.deepStrictEqual(r.warnings, []);
	});
});
