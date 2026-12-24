import * as assert from 'assert';

import { resolveConfig, type ShortcutsConfig } from '@verba/core';
import { MenuShortcutBinding, type MenuShortcutPorts } from '../../menuShortcut';
import { ObjectConfigProvider } from '../../config/verbaConfig';
import { useUiLanguage } from './uiLanguageHook';

function fakePorts(opts: { failRegister?: boolean } = {}) {
	const calls: string[] = [];
	const warnings: string[] = [];
	const handlers = new Map<string, () => void>();
	let opened = 0;
	const ports: MenuShortcutPorts = {
		setModifiers: async (m) => { calls.push(`modifiers:${m === null ? 'off' : m.join(',')}`); },
		register: async (a, onPress) => {
			calls.push(`register:${a}`);
			if (opts.failRegister) { throw new Error('taken'); }
			handlers.set(a, onPress);
		},
		unregister: async (a) => { calls.push(`unregister:${a}`); handlers.delete(a); },
		openMenu: async () => { opened += 1; },
		warn: (m) => { warnings.push(m); },
	};
	return { ports, calls, warnings, handlers, opened: () => opened };
}

const shortcuts = (openMenu: unknown): ShortcutsConfig =>
	resolveConfig(new ObjectConfigProvider(openMenu === undefined ? {} : { shortcuts: { openMenu } })).shortcuts;

suite('MenuShortcutBinding (VERBA-46)', () => {
	useUiLanguage('en');

	test('the default registers Control+Alt+M and switches the tap combination off', async () => {
		const f = fakePorts();
		await new MenuShortcutBinding(f.ports).apply(shortcuts(undefined));
		assert.deepStrictEqual(f.calls, ['register:Control+Alt+M', 'modifiers:off']);
		assert.deepStrictEqual(f.warnings, []);
	});

	test('a modifier-only combination goes to the event tap and registers nothing', async () => {
		const f = fakePorts();
		await new MenuShortcutBinding(f.ports).apply(shortcuts('Ctrl+Alt+Cmd'));
		assert.deepStrictEqual(f.calls, ['modifiers:control,option,command']);
		assert.deepStrictEqual(f.warnings, []);
	});

	test('a classic shortcut is registered, switches the tap combination off and opens the menu on press', async () => {
		const f = fakePorts();
		await new MenuShortcutBinding(f.ports).apply(shortcuts('Ctrl+Alt+M'));
		assert.deepStrictEqual(f.calls, ['register:Control+Alt+M', 'modifiers:off']);
		f.handlers.get('Control+Alt+M')!();
		await Promise.resolve();
		assert.strictEqual(f.opened(), 1);
	});

	test('a config change only replaces its own registration', async () => {
		const f = fakePorts();
		const b = new MenuShortcutBinding(f.ports);
		await b.apply(shortcuts('Ctrl+Alt+M'));
		await b.apply(shortcuts('Ctrl+Alt+M')); // unchanged: no churn
		await b.apply(shortcuts('Cmd+Alt+K'));
		await b.apply(shortcuts(null));
		assert.deepStrictEqual(f.calls, [
			'register:Control+Alt+M', 'modifiers:off',
			'modifiers:off',
			'unregister:Control+Alt+M', 'register:Alt+Command+K', 'modifiers:off',
			'unregister:Alt+Command+K', 'modifiers:off',
		]);
		assert.ok(!f.calls.some((c) => c.includes('Control+Alt+D')), 'never touches the dictation hotkey');
	});

	test('an invalid value warns once and uses the default', async () => {
		const f = fakePorts();
		const b = new MenuShortcutBinding(f.ports);
		await b.apply(shortcuts('Cmd'));
		await b.apply(shortcuts('Cmd')); // e.g. a tray change re-emits config:changed
		assert.strictEqual(f.warnings.length, 1);
		assert.match(f.warnings[0], /"Cmd"/);
		// The default stays registered; no churn on the repeated value.
		assert.deepStrictEqual(f.calls, ['register:Control+Alt+M', 'modifiers:off', 'modifiers:off']);
		// Fixed and broken again: warns again.
		await b.apply(shortcuts('Ctrl+Alt+Cmd'));
		await b.apply(shortcuts('Cmd'));
		assert.strictEqual(f.warnings.length, 2);
	});

	test('a registration failure is reported and retried on the next change', async () => {
		const f = fakePorts({ failRegister: true });
		const b = new MenuShortcutBinding(f.ports);
		await b.apply(shortcuts('Ctrl+Alt+M'));
		assert.strictEqual(f.warnings.length, 1);
		assert.match(f.warnings[0], /could not register/);
		await b.apply(shortcuts('Ctrl+Alt+M'));
		assert.deepStrictEqual(f.calls.filter((c) => c.startsWith('register')).length, 2);
		assert.ok(!f.calls.some((c) => c.startsWith('unregister')), 'nothing of ours to unregister');
	});

	test('quick successive changes are applied in order', async () => {
		const f = fakePorts();
		const b = new MenuShortcutBinding(f.ports);
		void b.apply(shortcuts('Ctrl+Alt+M'));
		await b.apply(shortcuts(null));
		assert.deepStrictEqual(f.calls, ['register:Control+Alt+M', 'modifiers:off', 'unregister:Control+Alt+M', 'modifiers:off']);
	});
});
