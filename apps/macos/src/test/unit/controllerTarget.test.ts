import * as assert from 'assert';
import * as sinon from 'sinon';

import { DictationController, type CleanupMeta, type ControllerDeps } from '../../controller';
import { HUD_MESSAGES } from '../../visualization/messagePresentation';
import { createDeps, startTarget } from './controller.test';
import { useUiLanguage } from './uiLanguageHook';

const START = startTarget({ class: 'generic' });

function make(overrides: Partial<ControllerDeps> = {}) {
	const deps = createDeps();
	const record = sinon.stub().resolves();
	const history = { captureTarget: sinon.stub().resolves({ bundleId: 'other.app', name: 'Other', secureInput: false }), record };
	const controller = new DictationController({
		...(deps as unknown as ControllerDeps), history, historyTimeoutMs: 30, ...overrides,
	});
	return { deps, controller, record };
}

async function dictate(controller: DictationController): Promise<void> {
	await controller.handleHotkey();
	await controller.handleHotkey();
}

suite('DictationController start target (VERBA-97)', () => {
	useUiLanguage('en');

	test('template, delivery and history follow the target read at the start, once', async () => {
		const { deps, controller, record } = make();
		let cleanedFor: CleanupMeta['target'];
		deps.cleanup.process.callsFake(async (_t: string, _c: unknown, _s: AbortSignal, meta: CleanupMeta) => {
			cleanedFor = meta.target;
			return 'cleaned text';
		});
		await controller.handleHotkey();
		assert.strictEqual(deps.captureTarget.callCount, 1, 'read while the recording starts');
		// The user switches away before the stop.
		deps.captureTarget.resolves({ ...START, id: 99, bundleId: 'other.app' });
		await controller.handleHotkey();
		assert.strictEqual(deps.captureTarget.callCount, 1);
		assert.deepStrictEqual(cleanedFor, START);
		sinon.assert.calledOnceWithExactly(deps.delivery.paste, 'cleaned text', 5, { submit: false, bringToFront: true });
		assert.strictEqual(record.firstCall.args[0].targetBundleId, 'com.apple.TextEdit', 'not the app in front at stop');
	});

	test('the target is read next to the capture start and does not delay it', async () => {
		const { deps, controller } = make();
		deps.captureTarget.returns(new Promise(() => {}));
		await controller.handleHotkey();
		sinon.assert.calledWith(deps.ui.setState, 'recording');
	});

	for (const [name, answer] of [
		['is unknown (Verba itself was in front)', () => Promise.resolve(null)],
		['could not be read', () => Promise.reject(new Error('ax broke'))],
		['never arrives', () => new Promise<null>(() => {})],
		['throws', () => { throw new Error('sync'); }],
	] as const) {
		test(`a target that ${name} is passed on as unknown, never guessed`, async () => {
			const { deps, controller } = make({ captureTarget: answer });
			await dictate(controller);
			sinon.assert.calledOnce(deps.delivery.paste);
			assert.strictEqual(deps.delivery.paste.firstCall.args[1], null);
		});
	}

	test('a lost target: text on the clipboard, a notice, and a history entry', async () => {
		const { deps, controller, record } = make();
		deps.delivery.paste.resolves('target-lost');
		await dictate(controller);
		sinon.assert.calledWithMatch(deps.notifier.warn, /clipboard/);
		sinon.assert.calledWith(deps.ui.showMessage, HUD_MESSAGES.secureInput);
		assert.strictEqual(record.firstCall.args[0].delivery, 'failed');
		assert.strictEqual(record.firstCall.args[0].cleanedText, 'cleaned text');
	});

	test('a discarded recording leaves no target to the next one', async () => {
		const { deps, controller } = make();
		await controller.handleHotkey();
		await controller.handleCancel();
		assert.strictEqual(deps.captureTarget.callCount, 1);
		deps.captureTarget.resolves({ ...START, id: 6 });
		await dictate(controller);
		assert.strictEqual(deps.delivery.paste.firstCall.args[1], 6);
	});
});
