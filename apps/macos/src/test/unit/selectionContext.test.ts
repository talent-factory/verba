import * as assert from 'assert';
import * as sinon from 'sinon';

import { buildCleanupPrompt, cleanupContextFor, DEFAULT_TEMPLATES, ObjectConfigProvider, resolveConfig, type Template } from '@verba/core';

import { loadConfig } from '../../config/verbaConfig';
import { DictationController, type CleanupMeta, type ControllerDeps } from '../../controller';
import { applySelectionRules, needsSelection, resolveSelectionContext, type SelectionCapture, type SelectionMeta } from '../../selectionContext';
import { selectTemplate } from '../../templateSelection';
import { HUD_MESSAGES } from '../../visualization/messagePresentation';
import { createDeps } from './controller.test';
import { useUiLanguage } from './uiLanguageHook';

const never = <T>(): Promise<T> => new Promise<T>(() => {});
const SELECTED: SelectionCapture = { kind: 'text', text: 'Der Server startet nicht.' };
const template = (name: string): Template => {
	const found = DEFAULT_TEMPLATES.find((t) => t.name === name);
	assert.ok(found, name);
	return found;
};
const TRANSFORM = template('Transform Selection');

suite('selectionContext: cleanup.selectionContext', () => {
	test('opt-in: only the nested boolean true switches it on', () => {
		assert.strictEqual(resolveSelectionContext({ cleanup: { selectionContext: true } }), true);
		for (const config of [
			{}, { cleanup: {} }, { cleanup: { provider: 'local' } }, { cleanup: { selectionContext: false } },
			{ cleanup: { selectionContext: 'true' } }, { cleanup: { selectionContext: 1 } },
			{ 'cleanup.selectionContext': true }, { cleanup: 'claude' }, { cleanup: null }, { cleanup: [] },
		]) {
			assert.strictEqual(resolveSelectionContext(config), false, JSON.stringify(config));
		}
	});

	test('loadConfig: off when absent or while config.json is malformed', async () => {
		assert.strictEqual((await loadConfig(async () => '{}')).selectionContext, false);
		assert.strictEqual((await loadConfig(async () => '{ not json')).selectionContext, false);
		assert.strictEqual((await loadConfig(async () => '{"cleanup":{"selectionContext":true}}')).selectionContext, true);
	});
});

suite('selectionContext: template rules', () => {
	useUiLanguage('en');

	const apply = (t: Template, selection?: SelectionCapture): SelectionMeta => {
		const meta: SelectionMeta = { selection };
		applySelectionRules(t, meta);
		return meta;
	};

	test('of the bundled templates only Transform Selection needs a selection', () => {
		assert.deepStrictEqual(DEFAULT_TEMPLATES.filter(needsSelection).map((t) => t.name), ['Transform Selection']);
	});

	test('a selection is protected from the raw transcript, except under Freitext', () => {
		assert.strictEqual(apply(TRANSFORM, SELECTED).protectSelection, true);
		assert.strictEqual(apply(template('JavaDoc'), SELECTED).protectSelection, true);
		assert.strictEqual(apply(template('Freitext'), SELECTED).protectSelection, false);
		assert.strictEqual(apply(template('JavaDoc'), { kind: 'none' }).protectSelection, false);
	});

	test('a template that needs a selection fails without one, says why, and still protects', () => {
		const reasons: Array<[SelectionCapture, RegExp]> = [
			[{ kind: 'none' }, /none could be read/],
			[{ kind: 'too-long' }, /too long/],
			[{ kind: 'withheld' }, /protected fields/],
			[{ kind: 'off' }, /"selectionContext": true/],
		];
		for (const [selection, reason] of reasons) {
			const meta: SelectionMeta = { selection };
			assert.throws(() => applySelectionRules(TRANSFORM, meta), reason);
			assert.strictEqual(meta.protectSelection, true);
		}
	});

	test('without a read selection (continuous dictation) nothing changes', () => {
		assert.deepStrictEqual(apply(TRANSFORM), { selection: undefined });
	});

	test('Transform Selection wins over mail and file type, but not in an agent pane', () => {
		const config = { templates: DEFAULT_TEMPLATES, activeTemplate: TRANSFORM, autoSelectTemplate: true };
		assert.strictEqual(selectTemplate(config, { class: 'generic', bundleId: 'com.apple.mail' }).name, 'Transform Selection');
		assert.strictEqual(selectTemplate(config, { class: 'editor', fileExts: ['md'] }).name, 'Transform Selection');
		assert.strictEqual(selectTemplate(config, { class: 'agent', agent: 'claude' }).name, 'Agent Instruction');
	});
});

suite('selectionContext: DictationController', () => {
	useUiLanguage('en');

	function make(capture: () => Promise<SelectionCapture>, { required = false, ...extra }: Partial<ControllerDeps> & { required?: boolean } = {}) {
		const deps = createDeps();
		const history = { captureTarget: sinon.stub().resolves({ bundleId: 'a', name: 'A', secureInput: false }), record: sinon.stub().resolves() };
		const controller = new DictationController({
			...(deps as unknown as ControllerDeps),
			history,
			selection: { capture, required: () => required },
			contextHintsWaitMs: 20,
			...extra,
		});
		return { deps, controller, history };
	}

	async function dictate(controller: DictationController): Promise<void> {
		await controller.handleHotkey();
		await controller.handleHotkey();
	}

	/** A cleanup that applies the rules for `t` like `wiring.ts`, then runs `answer`. */
	const cleanupWith = (t: Template, answer: () => Promise<string>): ControllerDeps['cleanup'] => ({
		process: async (_transcript, _context, _signal, meta?: CleanupMeta) => {
			if (meta) { applySelectionRules(t, meta); }
			return answer();
		},
	});

	function assertNotPasted({ deps, history }: ReturnType<typeof make>): void {
		assert.strictEqual(deps.delivery.paste.called, false, 'nothing pasted over the selection');
		assert.strictEqual(deps.delivery.herdrSend.called, false);
		assert.deepStrictEqual(deps.ui.showTranscript.args, [['raw transcript']], 'the text is not lost');
		assert.strictEqual(deps.ui.showMessage.calledWith(HUD_MESSAGES.selectionKept), true);
		assert.strictEqual(deps.notifier.warn.calledWithMatch(/nothing pasted/), true);
		assert.strictEqual(history.record.firstCall.args[0].delivery, 'shown');
	}

	test('the selection reaches the cleanup only: not the transcription, not the history', async () => {
		const run = make(async () => SELECTED);

		await dictate(run.controller);

		const context = run.deps.cleanup.process.firstCall.args[1];
		assert.strictEqual(context.selectedText, 'Der Server startet nicht.');
		assert.ok(!JSON.stringify(run.deps.deepgram.transcribe.args).includes('Server'));
		assert.ok(!JSON.stringify(run.history.record.args).includes('Server'));
		assert.deepStrictEqual(run.deps.delivery.paste.args, [['cleaned text']]);
	});

	test('it ends up in the prompt core builds, before the transcript', () => {
		const config = resolveConfig(new ObjectConfigProvider({}));
		const context = cleanupContextFor(config, { selectedText: 'Der Server startet nicht.' }, TRANSFORM);
		assert.strictEqual(
			buildCleanupPrompt('Übersetze das.', context).userMessage,
			'<selection>\nDer Server startet nicht.\n</selection>\n\n<transcript>\nÜbersetze das.\n</transcript>',
		);
	});

	test('no selection, a failure or a stall: a normal dictation without selected text', async () => {
		for (const capture of [
			async (): Promise<SelectionCapture> => ({ kind: 'none' }),
			() => Promise.reject(new Error('ax broke')),
			() => never<SelectionCapture>(),
		]) {
			const { deps, controller } = make(capture);
			await dictate(controller);
			assert.strictEqual('selectedText' in deps.cleanup.process.firstCall.args[1], false);
			assert.deepStrictEqual(deps.delivery.paste.args, [['cleaned text']]);
		}
	});

	test('a failed or stalled cleanup never replaces the selection with the instruction', async () => {
		for (const answer of [() => Promise.reject(new Error('HTTP 500')), () => never<string>()]) {
			const run = make(async () => SELECTED, { cleanup: cleanupWith(TRANSFORM, answer), cleanupTimeoutMs: 20 });
			await dictate(run.controller);
			assertNotPasted(run);
		}
	});

	test('a template that needs a selection does not paste when none could be read', async () => {
		const run = make(() => never<SelectionCapture>(), { required: true, cleanup: cleanupWith(TRANSFORM, async () => 'garbage') });
		await dictate(run.controller);
		assertNotPasted(run);
	});

	test('a missing cleanup key protects the selection before any template is chosen', async () => {
		const failingKey = { process: sinon.stub(), prepareApiKey: () => Promise.reject(new Error('no key')) };
		const captured = make(async () => SELECTED, { cleanup: failingKey });
		await dictate(captured.controller);
		assertNotPasted(captured);

		const unreadable = make(async () => ({ kind: 'none' }), { cleanup: failingKey, required: true });
		await dictate(unreadable.controller);
		assertNotPasted(unreadable);

		const nothingSelected = make(async () => ({ kind: 'none' }), { cleanup: failingKey });
		await dictate(nothingSelected.controller);
		assert.deepStrictEqual(nothingSelected.deps.delivery.paste.args, [['raw transcript']]);
	});

	test('under Freitext the raw transcript still replaces the selection', async () => {
		const { deps, controller } = make(async () => SELECTED, {
			cleanup: cleanupWith(template('Freitext'), () => Promise.reject(new Error('HTTP 500'))),
		});
		await dictate(controller);
		assert.deepStrictEqual(deps.delivery.paste.args, [['raw transcript']]);
	});

	test('Esc or a failed start drops the selection: the next dictation uses its own', async () => {
		const batch = (): (() => Promise<SelectionCapture>) => {
			const texts = ['stale', 'fresh'];
			return async () => ({ kind: 'text', text: texts.shift() ?? '' });
		};
		const cancelled = make(batch());
		await cancelled.controller.handleHotkey();
		await cancelled.controller.handleCancel();
		await dictate(cancelled.controller);
		assert.strictEqual(cancelled.deps.cleanup.process.firstCall.args[1].selectedText, 'fresh');

		const failed = make(batch());
		const invoke = failed.deps.invoke as unknown as sinon.SinonStub;
		invoke.withArgs('start_capture').onFirstCall().rejects(new Error('no mic'));
		invoke.withArgs('start_capture').onSecondCall().resolves(undefined);
		await failed.controller.handleHotkey();
		await dictate(failed.controller);
		assert.strictEqual(failed.deps.cleanup.process.firstCall.args[1].selectedText, 'fresh');
	});
});
