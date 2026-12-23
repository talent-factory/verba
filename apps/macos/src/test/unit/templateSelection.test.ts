import * as assert from 'assert';
import * as sinon from 'sinon';
import type { StartTarget } from '../../startTarget';

import { DEFAULT_TEMPLATES, type Template } from '@verba/core';

import { loadConfig } from '../../config/verbaConfig';
import { DictationController, type CleanupMeta, type ControllerDeps } from '../../controller';
import { resolveAutoSelectTemplate, agentRuleOnly, selectTemplate, type DictationTarget } from '../../templateSelection';
import { createDeps } from './controller.test';
import { useUiLanguage } from './uiLanguageHook';

const never = <T>(): Promise<T> => new Promise<T>(() => {});
const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

/** The manually chosen template: the fallback. */
const ACTIVE = 'Commit Message';

function choose(target: DictationTarget, templates: Template[] = DEFAULT_TEMPLATES, autoSelectTemplate = true): string {
	const activeTemplate = templates.find((t) => t.name === ACTIVE) ?? templates[0];
	return selectTemplate({ templates, activeTemplate, autoSelectTemplate }, target).name;
}
const editor = (...fileExts: string[]): DictationTarget => ({ class: 'editor', bundleId: 'com.microsoft.VSCode', fileExts });

suite('templateSelection: selectTemplate', () => {
	const cases: Array<[string, DictationTarget, string]> = [
		['an agent pane', { class: 'agent', agent: 'claude', bundleId: 'com.apple.Terminal' }, 'Agent Instruction'],
		['Apple Mail', { class: 'generic', bundleId: 'com.apple.mail' }, 'E-Mail'],
		['Outlook', { class: 'generic', bundleId: 'com.microsoft.Outlook' }, 'E-Mail'],
		['Spark', { class: 'generic', bundleId: 'com.readdle.SparkDesktop' }, 'E-Mail'],
		['Proton Mail', { class: 'generic', bundleId: 'ch.protonmail.desktop' }, 'E-Mail'],
		['Spark from the App Store', { class: 'generic', bundleId: 'com.readdle.SparkDesktop.appstore' }, 'E-Mail'],
		['a Java file', editor('java'), 'JavaDoc'],
		['a Kotlin file (extension differs from the language ID)', editor('kt'), 'JavaDoc'],
		['a Markdown file, any case', editor('MD'), 'Markdown'],
		['an unknown extension before the file', editor('project', 'md'), 'Markdown'],
		['a file type without a template', editor('ts'), ACTIVE],
		['a typed file before a folder that looks like one', editor('ts', 'java'), ACTIVE],
		// Rust sends the open file's extension first (Zed: `next.js — README.md`).
		['a Markdown file in a folder that looks like a typed one', editor('md', 'js'), 'Markdown'],
		['an editor without a file', editor(), ACTIVE],
		['a plain terminal', { class: 'generic', bundleId: 'com.apple.Terminal' }, ACTIVE],
		['an unknown app', { class: 'generic', bundleId: 'com.tinyspeck.slackmacgap' }, ACTIVE],
		['a bundle ID that is an Object property', { class: 'generic', bundleId: 'constructor' }, ACTIVE],
		['no app at all', { class: 'generic' }, ACTIVE],
	];
	for (const [what, target, expected] of cases) {
		test(`${what} → ${expected}`, () => assert.strictEqual(choose(target), expected));
	}

	test('without the target template in the list the active one stays', () => {
		const own: Template[] = [{ name: 'Mine', prompt: 'p' }];
		for (const target of [cases[0][1], cases[1][1], editor('java')]) {
			assert.strictEqual(choose(target, own), 'Mine');
		}
	});

	test('own fileTypes match by language ID or by extension; malformed ones are skipped', () => {
		const own = [
			{ name: 'Bad', prompt: 'p', fileTypes: 'rust' },
			{ name: 'Rust', prompt: 'p', fileTypes: ['Rust'] },
			{ name: 'Proto', prompt: 'p', fileTypes: [42, '.proto'] },
		] as unknown as Template[];
		assert.strictEqual(choose(editor('rs'), own), 'Rust');
		assert.strictEqual(choose(editor('proto'), own), 'Proto');
	});

	test('extensions map to the same language as in VS Code', () => {
		const own: Template[] = ['c', 'cpp', 'python'].map((id) => ({ name: id, prompt: 'p', fileTypes: [id] }));
		for (const [ext, language] of [['c', 'c'], ['h', 'cpp'], ['hh', 'cpp'], ['hxx', 'cpp'], ['pyi', 'python']]) {
			assert.strictEqual(choose(editor(ext), own), language, ext);
		}
	});

	test('switched off: always the active template, agent panes included', () => {
		for (const [, target] of cases) {
			assert.strictEqual(choose(target, DEFAULT_TEMPLATES, false), ACTIVE);
		}
	});

	test('a continuous dictation only knows agents, whatever app or file is in front', () => {
		assert.strictEqual(choose(agentRuleOnly({ class: 'generic', bundleId: 'com.apple.mail' })), ACTIVE);
		assert.strictEqual(choose(agentRuleOnly({ class: 'editor', fileExts: ['java'] })), ACTIVE);
		assert.strictEqual(choose(agentRuleOnly({ class: 'agent', agent: 'claude' })), 'Agent Instruction');
	});
});

suite('templateSelection: autoSelectTemplate', () => {
	test('on by default; anything unclear switches it off', () => {
		assert.strictEqual(resolveAutoSelectTemplate({}), true);
		assert.strictEqual(resolveAutoSelectTemplate({ autoSelectTemplate: true }), true);
		for (const v of [false, 'false', 0, null]) {
			assert.strictEqual(resolveAutoSelectTemplate({ autoSelectTemplate: v }), false, String(v));
		}
	});

	test('loadConfig resolves it; an unreadable file is off', async () => {
		assert.strictEqual((await loadConfig(async () => '{}')).autoSelectTemplate, true);
		assert.strictEqual((await loadConfig(async () => '{"autoSelectTemplate":false}')).autoSelectTemplate, false);
		assert.strictEqual((await loadConfig(async () => '{ not json')).autoSelectTemplate, false);
	});
});

suite('templateSelection: DictationController', () => {
	useUiLanguage('en');

	function make(preview: (target: StartTarget | null) => Promise<string>, extra: Partial<ControllerDeps> = {}) {
		const deps = createDeps();
		const controller = new DictationController({ ...(deps as unknown as ControllerDeps), template: { preview }, ...extra });
		return { deps, controller };
	}
	const shown = (deps: ReturnType<typeof createDeps>): string[] => deps.ui.showTemplate.getCalls().map((c) => c.args[0] as string);

	test('the choice is shown while recording, after the recording state', async () => {
		const { deps, controller } = make(async (target) => target?.bundleId === 'com.apple.TextEdit' ? 'E-Mail' : 'wrong target');

		await controller.handleHotkey();
		await tick();

		assert.deepStrictEqual(shown(deps), ['E-Mail']);
		assert.ok(deps.ui.showTemplate.calledAfter(deps.ui.setState));
	});

	test('a preview that never settles, rejects or throws costs only the name', async () => {
		for (const preview of [
			() => never<string>(),
			() => Promise.reject(new Error('ax broke')),
			(): Promise<string> => { throw new Error('sync throw'); },
		]) {
			const { deps, controller } = make(preview);
			await controller.handleHotkey();
			await controller.handleHotkey();
			assert.deepStrictEqual(shown(deps), []);
			assert.strictEqual(deps.delivery.paste.callCount, 1);
			assert.strictEqual(deps.notifier.error.called, false);
		}
	});

	test('Esc drops a pending preview: it never names the next recording', async () => {
		let resolveFirst: (name: string) => void = () => {};
		const answers = [new Promise<string>((r) => { resolveFirst = r; }), never<string>()];
		const { deps, controller } = make(() => answers.shift()!);

		await controller.handleHotkey();
		await controller.handleCancel();
		await controller.handleHotkey();
		resolveFirst('E-Mail');
		await tick();

		assert.deepStrictEqual(shown(deps), []);
	});

	test('the choice at cleanup replaces the preview: shown and recorded in the history', async () => {
		const record = sinon.stub().resolves();
		const { deps, controller } = make(async () => 'E-Mail', {
			history: { captureTarget: async () => ({ bundleId: 'x', name: 'X', secureInput: false }), record },
		});
		deps.cleanup.process.callsFake(async (_t: string, _c: unknown, _s: AbortSignal, meta: CleanupMeta) => {
			meta.templateName = 'JavaDoc';
			meta.onTemplate?.('JavaDoc');
			return 'cleaned';
		});

		await controller.handleHotkey();
		await tick();
		await controller.handleHotkey();

		assert.deepStrictEqual(shown(deps), ['E-Mail', 'JavaDoc']);
		assert.strictEqual(record.firstCall.args[0].templateName, 'JavaDoc');
	});

	test('a choice reported after the dictation is over is not shown', async () => {
		const { deps, controller } = make(() => never<string>());
		let late: CleanupMeta | undefined;
		deps.cleanup.process.callsFake(async (_t: string, _c: unknown, _s: AbortSignal, meta: CleanupMeta) => {
			late = meta;
			return 'cleaned';
		});

		await controller.handleHotkey();
		await controller.handleHotkey();
		late?.onTemplate?.('E-Mail');
		assert.deepStrictEqual(shown(deps), [], 'idle');

		// The next dictation is being cleaned when the first one's choice arrives.
		const first = late;
		deps.cleanup.process.callsFake(() => never<string>());
		await controller.handleHotkey();
		void controller.handleHotkey();
		await tick();
		assert.ok(deps.ui.setState.lastCall.calledWith('processing'));
		first?.onTemplate?.('E-Mail');
		assert.deepStrictEqual(shown(deps), [], 'during the next dictation');
	});
});
