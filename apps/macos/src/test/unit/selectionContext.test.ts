import * as assert from 'assert';
import * as sinon from 'sinon';

import { buildCleanupPrompt, cleanupContextFor, DEFAULT_TEMPLATES, ObjectConfigProvider, resolveConfig, type Template } from '@verba/core';

import { loadConfig } from '../../config/verbaConfig';
import { DictationController, type CleanupMeta, type ControllerDeps } from '../../controller';
import { applySelectionRules, createSelectionPort, needsSelection, protectsBeforeTemplate, resolveSelectionContext, resolveSelectionCopyFallback, restoreOuterWhitespace, selectionForTarget, withSelectionRules, type SelectionCapture, type SelectionMeta } from '../../selectionContext';
import { selectTemplate, templateForCleanup } from '../../templateSelection';
import { HUD_MESSAGES } from '../../visualization/messagePresentation';
import { createDeps, startTarget } from './controller.test';
import { useUiLanguage } from './uiLanguageHook';

const never = <T>(): Promise<T> => new Promise<T>(() => {});
const SELECTED = { kind: 'text' as const, text: 'Der Server startet nicht.', pid: 7 } satisfies SelectionCapture;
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

suite('selectionContext: cleanup.selectionCopyFallback', () => {
	test('an opt-in of its own, off by default', async () => {
		assert.strictEqual(resolveSelectionCopyFallback({ cleanup: { selectionCopyFallback: true } }), true);
		for (const config of [{}, { cleanup: { selectionContext: true } }, { cleanup: { selectionCopyFallback: 'true' } }, { 'cleanup.selectionCopyFallback': true }]) {
			assert.strictEqual(resolveSelectionCopyFallback(config), false, JSON.stringify(config));
		}
		assert.strictEqual((await loadConfig(async () => '{"cleanup":{"selectionContext":true}}')).selectionCopyFallback, false);
		assert.strictEqual((await loadConfig(async () => '{"cleanup":{"selectionCopyFallback":true}}')).selectionCopyFallback, true);
		assert.strictEqual((await loadConfig(async () => '{ not json')).selectionCopyFallback, false);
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

	test('marked text, also when not usable, is protected from the raw transcript under every template', () => {
		for (const name of ['Transform Selection', 'JavaDoc', 'Freitext']) {
			assert.strictEqual(apply(template(name), SELECTED).protectSelection, true, name);
		}
		for (const [kind, expected] of [['too-long', true], ['withheld', true], ['unreadable', true], ['none', false], ['terminal', false], ['off', false], ['no-permission', false]] as const) {
			assert.strictEqual(apply(template('JavaDoc'), { kind }).protectSelection, expected, kind);
		}
	});

	test('before a template is chosen, a terminal (maybe an agent pane) or the feature off blocks nothing', () => {
		assert.strictEqual(protectsBeforeTemplate(SELECTED, false), true);
		assert.strictEqual(protectsBeforeTemplate({ kind: 'too-long' }, false), true);
		assert.strictEqual(protectsBeforeTemplate({ kind: 'none' }, true), true);
		assert.strictEqual(protectsBeforeTemplate({ kind: 'none' }, false), false);
		assert.strictEqual(protectsBeforeTemplate({ kind: 'terminal' }, true), false);
		assert.strictEqual(protectsBeforeTemplate({ kind: 'off' }, true), false);
	});

	test('the port reads nothing unless opted in', async () => {
		const invoke = sinon.stub().resolves(SELECTED);
		const config = { selectionContext: false, selectionCopyFallback: false, terminalApps: ['com.apple.Terminal'], activeTemplate: TRANSFORM };
		const port = createSelectionPort(invoke as never, () => config);

		assert.deepStrictEqual(await port.capture(), { kind: 'off' });
		assert.strictEqual(invoke.called, false);

		config.selectionContext = true;
		assert.deepStrictEqual(await port.capture(), SELECTED);
		assert.deepStrictEqual(invoke.args, [['selected_text', { terminalApps: ['com.apple.Terminal'] }]]);

		await port.capture(7);
		assert.deepStrictEqual(invoke.lastCall.args, ['selected_text', { terminalApps: ['com.apple.Terminal'], pid: 7 }]);

		assert.strictEqual(port.required(), true);
		config.activeTemplate = template('Freitext');
		assert.strictEqual(port.required(), false);
	});

	test('⌘C needs both opt-ins, a template that needs a selection and an app that reported none', async () => {
		const invoke = sinon.stub().resolves(SELECTED);
		const on = { selectionContext: true, selectionCopyFallback: true, terminalApps: ['com.apple.Terminal'], activeTemplate: TRANSFORM };
		const port = (config: typeof on) => createSelectionPort(invoke as never, () => config);

		for (const kind of ['none', 'unreadable'] as const) {
			assert.strictEqual(port(on).needsCopy({ kind }), true, kind);
			for (const off of [{ selectionContext: false }, { selectionCopyFallback: false }, { activeTemplate: template('JavaDoc') }]) {
				assert.strictEqual(port({ ...on, ...off }).needsCopy({ kind }), false, JSON.stringify(Object.keys(off)));
			}
		}
		for (const selection of [SELECTED, ...(['too-long', 'withheld', 'terminal', 'no-permission', 'off'] as const).map((kind) => ({ kind }))]) {
			assert.strictEqual(port(on).needsCopy(selection), false, selection.kind);
		}

		assert.deepStrictEqual(await port(on).copy(3), SELECTED);
		assert.deepStrictEqual(invoke.args, [['copy_selected_text', { terminalApps: ['com.apple.Terminal'], targetId: 3 }]]);
	});

	test('templateForCleanup reports the template and refuses one without its selection', () => {
		const config = { templates: DEFAULT_TEMPLATES, activeTemplate: TRANSFORM, autoSelectTemplate: true };
		const onTemplate = sinon.stub();
		const meta: CleanupMeta = { selection: SELECTED, onTemplate };
		assert.strictEqual(templateForCleanup(config, { class: 'generic', pid: 7 }, meta), TRANSFORM);
		assert.strictEqual(meta.templateName, 'Transform Selection');
		assert.strictEqual(meta.protectSelection, true);
		assert.deepStrictEqual(onTemplate.args, [['Transform Selection']]);
		assert.throws(() => templateForCleanup(config, { class: 'generic' }, { selection: { kind: 'none' } }), /none could be read/);
	});

	test('text marked in another app never reaches the prompt for the start target', () => {
		const config = { templates: DEFAULT_TEMPLATES, activeTemplate: template('JavaDoc'), autoSelectTemplate: true };
		const sent = (target: Parameters<typeof templateForCleanup>[1]) => {
			const meta: CleanupMeta = { selection: SELECTED };
			const chosen = templateForCleanup(config, target, meta);
			const context = withSelectionRules({ selectedText: SELECTED.text }, chosen, meta);
			return { template: chosen.name, selectedText: context.selectedText, protected: meta.protectSelection };
		};
		assert.deepStrictEqual(sent({ class: 'generic', pid: 7 }), { template: 'JavaDoc', selectedText: SELECTED.text, protected: true });
		assert.deepStrictEqual(sent({ class: 'agent', agent: 'claude', pid: 8 }), { template: 'Agent Instruction', selectedText: undefined, protected: false });
		// Something may be marked in the new app too; an unknown app (detection failed) counts as another one.
		for (const target of [{ class: 'generic', pid: 8 }, { class: 'generic' }] as const) {
			assert.deepStrictEqual(sent(target), { template: 'JavaDoc', selectedText: undefined, protected: true });
		}
		assert.throws(() => templateForCleanup({ ...config, activeTemplate: TRANSFORM }, { class: 'generic', pid: 8 }, { selection: SELECTED }), /none could be read/);
	});

	test('only marked text depends on the app', () => {
		for (const kind of ['none', 'too-long', 'withheld', 'unreadable', 'terminal', 'no-permission', 'off'] as const) {
			assert.deepStrictEqual(selectionForTarget({ kind }, { class: 'agent', pid: 8 }), { kind });
		}
		assert.strictEqual(selectionForTarget(undefined, { class: 'generic', pid: 8 }), undefined);
	});

	test('a template that needs a selection fails without one, says why, and still protects', () => {
		const reasons: Array<[SelectionCapture, RegExp]> = [
			[{ kind: 'none' }, /none could be read/],
			[{ kind: 'too-long' }, /too long/],
			[{ kind: 'whole-line' }, /one whole line/],
			[{ kind: 'clipboard-in-use' }, /could not be put back/],
			[{ kind: 'not-copied' }, /release all keys/],
			[{ kind: 'withheld' }, /protected fields/],
			[{ kind: 'off' }, /"selectionContext": true/],
		];
		for (const [selection, reason] of reasons) {
			const meta: SelectionMeta = { selection };
			assert.throws(() => applySelectionRules(TRANSFORM, meta), reason);
			assert.strictEqual(meta.protectSelection, true);
		}
		// Nothing can be pasted: the delivery shows the Accessibility onboarding.
		const meta: SelectionMeta = { selection: { kind: 'no-permission' } };
		assert.throws(() => applySelectionRules(TRANSFORM, meta), /Accessibility/);
		assert.strictEqual(meta.protectSelection, false);
	});

	test('without a read selection (continuous dictation) nothing changes', () => {
		assert.deepStrictEqual(apply(TRANSFORM), { selection: undefined });
	});

	test('Freitext does not send the selection, unless the own prompt names it; core still protects it', () => {
		const context = { selectedText: 'Alt.', detectedLanguage: 'de' };
		const meta: SelectionMeta = { selection: SELECTED, protectSelection: true };
		const own = { name: 'Freitext', prompt: 'Apply it to <selection>.' };
		assert.deepStrictEqual(withSelectionRules(context, template('Freitext'), meta), { detectedLanguage: 'de', mayReplaceSelection: true });
		for (const t of [TRANSFORM, template('JavaDoc'), own]) {
			assert.deepStrictEqual(withSelectionRules(context, t, meta), { ...context, mayReplaceSelection: true }, t.name);
		}
		assert.deepStrictEqual(withSelectionRules({ detectedLanguage: 'de' }, TRANSFORM, undefined), { detectedLanguage: 'de' });
	});

	test('outer whitespace comes back only while the same text is still marked', () => {
		const marked: SelectionCapture = { kind: 'text', text: '\t Ein Satz.\n', pid: 7 };
		assert.strictEqual(restoreOuterWhitespace('A sentence.', marked, marked), '\t A sentence.\n');
		assert.strictEqual(restoreOuterWhitespace('  A sentence.\n\n', marked, marked), '  A sentence.\n\n', 'the model kept its own');
		for (const now of [SELECTED, { kind: 'terminal' }, { kind: 'none' }, { kind: 'unreadable' }] as SelectionCapture[]) {
			assert.strictEqual(restoreOuterWhitespace('A sentence.', marked, now), 'A sentence.', now.kind);
		}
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
			selection: { capture, required: () => required, needsCopy: () => false, copy: () => Promise.reject(new Error('no ⌘C expected')) },
			contextHintsWaitMs: 20,
			...extra,
		});
		return { deps, controller, history };
	}

	async function dictate(controller: DictationController): Promise<void> {
		await controller.handleHotkey();
		await controller.handleHotkey();
	}

	/** A cleanup with `t` active, choosing the template as `wiring.ts` does, then running `answer`. */
	const cleanupWith = (t: Template, answer: () => Promise<string>): ControllerDeps['cleanup'] => ({
		process: async (_transcript, _context, _signal, meta?: CleanupMeta) => {
			templateForCleanup({ templates: DEFAULT_TEMPLATES, activeTemplate: t, autoSelectTemplate: true }, { class: 'generic', pid: 7 }, meta);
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
		assert.deepStrictEqual(run.deps.delivery.paste.args.map((args: unknown[]) => args[0]), ['cleaned text']);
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
			assert.deepStrictEqual(deps.delivery.paste.args.map((args: unknown[]) => args[0]), ['cleaned text']);
		}
	});

	test('a marked line break is pasted back if the start app still has the same text marked', async () => {
		const marked: SelectionCapture = { kind: 'text', text: 'Ein Satz.\n', pid: 7 };
		for (const [now, pasted] of [[marked, 'A sentence.\n'], [{ kind: 'none' }, 'A sentence.']] as Array<[SelectionCapture, string]>) {
			const capture = sinon.stub().resolves(now);
			capture.onFirstCall().resolves(marked);
			const run = make(capture, { cleanup: cleanupWith(TRANSFORM, async () => 'A sentence.') });
			await dictate(run.controller);
			assert.strictEqual(run.deps.delivery.paste.firstCall.args[0], pasted);
			// Not the app in front by then (VERBA-97).
			assert.deepStrictEqual(capture.args, [[], [startTarget({ class: 'generic' }).pid]]);
		}
	});

	test('a failed or stalled cleanup never replaces the selection with the instruction', async () => {
		for (const answer of [() => Promise.reject(new Error('HTTP 500')), () => never<string>()]) {
			const run = make(async () => SELECTED, { cleanup: cleanupWith(TRANSFORM, answer), cleanupTimeoutMs: 20 });
			await dictate(run.controller);
			assertNotPasted(run);
		}
	});

	test('a failed or stalled read counts as maybe marked: a failed cleanup pastes nothing', async () => {
		for (const capture of [() => Promise.reject(new Error('ax broke')), () => never<SelectionCapture>()]) {
			const run = make(capture, { cleanup: cleanupWith(template('E-Mail'), () => Promise.reject(new Error('HTTP 500'))) });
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
		assert.deepStrictEqual(nothingSelected.deps.delivery.paste.args.map((args: unknown[]) => args[0]), ['raw transcript']);
	});

	test('a selection that is too long is announced, and protected when the cleanup fails', async () => {
		const run = make(async () => ({ kind: 'too-long' }), {
			cleanup: cleanupWith(template('E-Mail'), () => Promise.reject(new Error('HTTP 500'))),
		});
		await dictate(run.controller);
		assertNotPasted(run);
		assert.strictEqual(run.deps.notifier.warn.calledWithMatch(/longer than 6,000/), true);
	});

	test('the warning carries the reason: the setting when off, the slow provider on a timeout', async () => {
		const off = make(async () => ({ kind: 'off' }), { required: true, cleanup: cleanupWith(TRANSFORM, async () => 'garbage') });
		await dictate(off.controller);
		assertNotPasted(off);
		assert.strictEqual(off.deps.notifier.warn.calledWithMatch(/"selectionContext": true/), true);

		const slow = make(async () => SELECTED, { cleanup: cleanupWith(TRANSFORM, () => never<string>()), cleanupTimeoutMs: 20 });
		await dictate(slow.controller);
		assert.strictEqual(slow.deps.notifier.warn.calledWithMatch(/Claude did not answer in time/), true);
	});

	test('a missing key in an agent pane still delivers, although Transform Selection is active', async () => {
		const run = make(async () => ({ kind: 'terminal' }), {
			required: true, cleanup: { process: sinon.stub(), prepareApiKey: () => Promise.reject(new Error('no key')) },
		});
		run.deps.captureTarget.resolves(startTarget({ class: 'agent', agent: 'claude', paneId: 'p1' }));
		await dictate(run.controller);
		assert.deepStrictEqual(run.deps.delivery.herdrSend.args, [['p1', 'raw transcript', false]]);
	});

	test('after Esc or a failed start the next dictation uses its own selection', async () => {
		const batch = (): (() => Promise<SelectionCapture>) => {
			const texts = ['stale', 'fresh'];
			return async () => ({ kind: 'text', text: texts.shift() ?? '', pid: 7 });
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

	/** An app that reports no selection, with *Transform Selection* active. */
	function makeCopy(copy: sinon.SinonStub, extra: Partial<ControllerDeps> = {}) {
		return make(async () => ({ kind: 'none' }), {
			cleanup: cleanupWith(TRANSFORM, async () => 'A sentence.'),
			selection: { capture: async () => ({ kind: 'none' }), required: () => true, needsCopy: ({ kind }) => kind === 'none', copy },
			selectionCopyWaitMs: 20,
			...extra,
		});
	}

	test('an unreported selection is copied from the start target after the recording, and used', async () => {
		const copy = sinon.stub().resolves(SELECTED);
		const process = sinon.stub().resolves('A sentence.');
		const run = makeCopy(copy, { cleanup: { process } });
		await run.controller.handleHotkey();
		assert.strictEqual(copy.called, false, 'not while recording: a push-to-talk key is held');
		await run.controller.handleHotkey();

		assert.deepStrictEqual(copy.args, [[startTarget({ class: 'generic' }).id]]);
		sinon.assert.callOrder((run.deps.invoke as unknown as sinon.SinonStub).withArgs('stop_capture'), copy, process);
		assert.strictEqual(process.firstCall.args[1].selectedText, SELECTED.text);
		assert.ok(!JSON.stringify([run.deps.deepgram.transcribe.args, run.history.record.args]).includes('Server'));
	});

	test('a recording discarded with Esc sends no ⌘C', async () => {
		const copy = sinon.stub().resolves(SELECTED);
		const run = makeCopy(copy);
		await run.controller.handleHotkey();
		await run.controller.handleCancel();
		assert.strictEqual(copy.called, false);
	});

	test('the copy does not delay the transcription', async () => {
		let settled = false;
		const copy = sinon.stub().callsFake(() => new Promise<SelectionCapture>((resolve) => setTimeout(() => { settled = true; resolve(SELECTED); }, 30)));
		const run = makeCopy(copy, { selectionCopyWaitMs: 1000 });
		const transcribe = run.deps.deepgram.transcribe as sinon.SinonStub;
		transcribe.callsFake(async () => {
			assert.strictEqual(settled, false, 'started while the copy was still running');
			return { text: 'raw transcript' };
		});
		await dictate(run.controller);
		assert.strictEqual(transcribe.callCount, 1);
		assert.deepStrictEqual(run.deps.delivery.paste.args.map((args: unknown[]) => args[0]), ['A sentence.']);
	});

	test('a copy that never ends is given up', async () => {
		const run = makeCopy(sinon.stub().callsFake(() => never()));
		await dictate(run.controller);
		assertNotPasted(run);
	});

	test('a failed or refused copy, or an unknown start target, pastes nothing', async () => {
		for (const copy of [sinon.stub().rejects(new Error('broke')), sinon.stub().resolves({ kind: 'whole-line' }), sinon.stub().resolves({ kind: 'clipboard-in-use' })]) {
			const run = makeCopy(copy);
			await dictate(run.controller);
			assertNotPasted(run);
		}
		const copy = sinon.stub().resolves(SELECTED);
		const unknown = makeCopy(copy);
		unknown.deps.captureTarget.resolves(null);
		await dictate(unknown.controller);
		assert.strictEqual(copy.called, false);
		assertNotPasted(unknown);
	});

	test('a copied selection with a line break is copied once more before it is given back', async () => {
		const marked: SelectionCapture = { kind: 'text', text: 'Ein Satz.\nNoch einer.\n', pid: 7 };
		for (const [now, pasted] of [[marked, 'A sentence.\n'], [{ kind: 'none' }, 'A sentence.']] as Array<[SelectionCapture, string]>) {
			const copy = sinon.stub().resolves(now);
			copy.onFirstCall().resolves(marked);
			const run = makeCopy(copy);
			await dictate(run.controller);
			const { id } = startTarget({ class: 'generic' });
			assert.deepStrictEqual(copy.args, [[id], [id]]);
			assert.strictEqual(run.deps.delivery.paste.firstCall.args[0], pasted);
		}
	});
});
