import * as assert from 'assert';

import { resolveConfig, type ShortcutsConfig } from '@verba/core';
import { PasteLastBinding, type PasteLastPorts } from '../../pasteLast';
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
