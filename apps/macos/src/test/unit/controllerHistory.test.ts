import * as assert from 'assert';
import * as sinon from 'sinon';
import { NoSpeechError } from '@verba/core';
import { DictationController, type CleanupMeta, type ControllerDeps } from '../../controller';
import type { HistoryEntryInput, TargetApp } from '../../history/historyEntry';
import { KeyPromptCoordinator } from '../../keyPrompt';
import { createDeps, startTarget } from './controller.test';
import { createFakePromptPorts } from './fakeKeyPromptPorts';
import { useUiLanguage } from './uiLanguageHook';

const TEXTEDIT: TargetApp = { bundleId: 'com.apple.TextEdit', name: 'TextEdit', secureInput: false };

function historyFake(target: TargetApp | null = TEXTEDIT) {
	return {
		captureTarget: sinon.stub().resolves(target),
		record: sinon.stub().resolves(),
	};
}

/** createDeps() plus a history fake and a cleanup that reports its template. */
function depsWithHistory(history = historyFake()) {
	const deps = createDeps();
	deps.cleanup.process = sinon.stub().callsFake(
		async (_t: string, _c: unknown, _s?: AbortSignal, meta?: CleanupMeta) => {
			if (meta) { meta.templateName = 'Commit Message'; }
			return 'cleaned text';
		},
	);
	return { ...deps, history, historyTimeoutMs: 50 };
}

async function dictate(controller: DictationController): Promise<void> {
	await controller.handleHotkey();
	await controller.handleHotkey();
}

function recorded(history: ReturnType<typeof historyFake>): HistoryEntryInput {
	assert.strictEqual(history.record.callCount, 1, 'exactly one history entry');
	return history.record.firstCall.args[0] as HistoryEntryInput;
}

suite('DictationController history (VERBA-13)', () => {
	useUiLanguage('en');

	test('a pasted dictation is recorded with transcript, cleaned text, template and target app', async () => {
		const deps = depsWithHistory();
		await dictate(new DictationController(deps as unknown as ControllerDeps));

		const e = recorded(deps.history);
		// this dictation's own recording goes along, not "the latest capture"
		assert.strictEqual(deps.history.record.firstCall.args[1], '/tmp/rec.wav');
		assert.strictEqual(e.rawTranscript, 'raw transcript');
		assert.strictEqual(e.cleanedText, 'cleaned text');
		assert.strictEqual(e.templateName, 'Commit Message');
		assert.strictEqual(e.cleanupStatus, 'cleaned');
		assert.strictEqual(e.delivery, 'pasted');
		assert.strictEqual(e.intent, 'insert');
		assert.strictEqual(e.targetBundleId, 'com.apple.TextEdit');
		assert.strictEqual(e.targetAppName, 'TextEdit');
		assert.strictEqual(e.detectedLanguage, 'en');
		assert.ok(typeof e.createdAt === 'number' && e.createdAt > 0);
	});

	test('a mixed recording: the history gets the majority language, the cleanup no hint (VERBA-79)', async () => {
		const deps = depsWithHistory();
		deps.deepgram.transcribe.resolves({ text: 'raw transcript', detectedLanguage: 'de', mixedLanguages: true });
		await dictate(new DictationController(deps as unknown as ControllerDeps));

		assert.strictEqual(deps.history.record.firstCall.args[0].detectedLanguage, 'de');
		assert.deepStrictEqual(deps.cleanup.process.firstCall.args[1], { mixedMainLanguage: 'de' });
	});

	test('a submit on a non-agent surface (Enter skipped) is recorded as pasted (VERBA-58)', async () => {
		const deps = depsWithHistory();
		let armed: (() => void) | null = null;
		const controller = new DictationController({
			...deps,
			schedule: (fn: () => void) => { armed = fn; return () => {}; },
		} as unknown as ControllerDeps);

		await controller.handlePttDown('submit');
		armed!(); // threshold elapsed → begins recording
		await new Promise((r) => setTimeout(r, 0));
		await controller.handlePttUp();
		await new Promise((r) => setTimeout(r, 0));

		const e = recorded(deps.history);
		assert.strictEqual(e.delivery, 'pasted', 'history_v1 has no own value for it');
		assert.strictEqual(e.intent, 'submit');
	});

	test('the target app is read before stop_capture (the user app is still in front)', async () => {
		const deps = depsWithHistory();
		await dictate(new DictationController(deps as unknown as ControllerDeps));
		const stop = (deps.invoke as unknown as sinon.SinonStub).withArgs('stop_capture');
		assert.ok(deps.history.captureTarget.calledBefore(stop), 'captured before stop_capture');
	});

	test('a cleanup error records the raw transcript as raw-fallback without a template', async () => {
		const deps = depsWithHistory();
		deps.cleanup.process = sinon.stub().callsFake(async (_t: string, _c: unknown, _s?: AbortSignal, meta?: CleanupMeta) => {
			if (meta) { meta.templateName = 'Commit Message'; }
			throw new Error('overloaded');
		});
		await dictate(new DictationController(deps as unknown as ControllerDeps));

		const e = recorded(deps.history);
		assert.strictEqual(e.cleanedText, 'raw transcript');
		assert.strictEqual(e.cleanupStatus, 'raw-fallback');
		assert.strictEqual(e.templateName, null);
	});

	test('a missing Anthropic key records cleanup as skipped', async () => {
		const deps = depsWithHistory();
		const cleanup = { ...deps.cleanup, prepareApiKey: sinon.stub().rejects(new Error('no key')) };
		await dictate(new DictationController({ ...deps, cleanup } as unknown as ControllerDeps));

		const e = recorded(deps.history);
		assert.strictEqual(e.cleanupStatus, 'skipped');
		assert.strictEqual(e.templateName, null);
		assert.strictEqual(e.cleanedText, 'raw transcript');
	});

	test('a Secure-Input outcome is never recorded (often a password field)', async () => {
		const deps = depsWithHistory();
		deps.delivery.paste = sinon.stub().resolves('secure-input');
		await dictate(new DictationController(deps as unknown as ControllerDeps));
		assert.strictEqual(deps.history.record.called, false);
	});

	test('a slow target read never keeps the microphone running: stop_capture comes first', async () => {
		let resolveTarget!: (t: TargetApp) => void;
		const history = { ...historyFake(), captureTarget: sinon.stub().returns(new Promise<TargetApp>((r) => { resolveTarget = r; })) };
		const deps = { ...depsWithHistory(history), historyTimeoutMs: 5_000 };
		const invoke = deps.invoke as unknown as sinon.SinonStub;
		const controller = new DictationController(deps as unknown as ControllerDeps);
		await controller.handleHotkey();
		const stopping = controller.handleHotkey();
		await new Promise((r) => setTimeout(r, 10));
		assert.ok(invoke.calledWith('stop_capture'), 'stop_capture must not wait for the target read');
		resolveTarget(TEXTEDIT);
		await stopping;
		assert.strictEqual(recorded(history).targetBundleId, 'com.apple.TextEdit');
	});

	test('the recording is deleted on every path, also when no entry is written', async () => {
		const secure = depsWithHistory(historyFake({ ...TEXTEDIT, secureInput: true }));
		await dictate(new DictationController(secure as unknown as ControllerDeps));
		assert.ok((secure.invoke as unknown as sinon.SinonStub).calledWith('discard_capture', { path: '/tmp/rec.wav' }));
		const normal = depsWithHistory();
		await dictate(new DictationController(normal as unknown as ControllerDeps));
		const inv = normal.invoke as unknown as sinon.SinonStub;
		assert.ok(inv.calledWith('discard_capture', { path: '/tmp/rec.wav' }));
		assert.ok(normal.history.record.calledBefore(inv.withArgs('discard_capture')), 'the entry takes the audio first');
	});

	test('Secure Input on at recording stop: nothing recorded on any delivery path', async () => {
		const secureTarget: TargetApp = { ...TEXTEDIT, secureInput: true };
		const paths: ((d: ReturnType<typeof depsWithHistory>) => void)[] = [
			() => {}, // paste succeeds anyway
			(d) => { d.delivery.hasAccessibility = sinon.stub().resolves(false); }, // shown
			(d) => { d.delivery.paste = sinon.stub().rejects(new Error('broke')); }, // failed
			(d) => { d.captureTarget.resolves(startTarget({ class: 'agent', agent: 'claude', paneId: 'p1' })); }, // herdr
		];
		for (const path of paths) {
			const deps = depsWithHistory(historyFake(secureTarget));
			path(deps);
			await dictate(new DictationController(deps as unknown as ControllerDeps));
			assert.strictEqual(deps.history.record.called, false);
		}
	});

	test('a failed delivery is recorded as failed (the text is not lost)', async () => {
		const deps = depsWithHistory();
		deps.delivery.paste = sinon.stub().rejects(new Error('paste broke'));
		await dictate(new DictationController(deps as unknown as ControllerDeps));
		assert.strictEqual(recorded(deps.history).delivery, 'failed');
	});

	test('missing Accessibility is recorded as shown', async () => {
		const deps = depsWithHistory();
		deps.delivery.hasAccessibility = sinon.stub().resolves(false);
		await dictate(new DictationController(deps as unknown as ControllerDeps));
		assert.strictEqual(recorded(deps.history).delivery, 'shown');
	});

	test('focus lost after a key prompt is recorded as shown, nothing pasted', async () => {
		const deps = depsWithHistory();
		const keyPromptFocusLost = sinon.stub();
		keyPromptFocusLost.onFirstCall().resolves(false);
		keyPromptFocusLost.onSecondCall().resolves(true);
		await dictate(new DictationController({ ...deps, keyPromptFocusLost } as unknown as ControllerDeps));
		assert.strictEqual(recorded(deps.history).delivery, 'shown');
		assert.strictEqual(deps.delivery.paste.called, false);
	});

	test('no text, no entry: no speech, transcription failure, stop failure', async () => {
		for (const setupFailure of [
			(d: ReturnType<typeof depsWithHistory>) => { d.deepgram.transcribe = sinon.stub().rejects(new NoSpeechError('no speech')); },
			(d: ReturnType<typeof depsWithHistory>) => { d.deepgram.transcribe = sinon.stub().rejects(new Error('dg down')); },
			(d: ReturnType<typeof depsWithHistory>) => { (d.invoke as unknown as sinon.SinonStub).withArgs('stop_capture').rejects(new Error('mic')); },
		]) {
			const deps = depsWithHistory();
			setupFailure(deps);
			await dictate(new DictationController(deps as unknown as ControllerDeps));
			assert.strictEqual(deps.history.record.called, false);
		}
	});

	test('a rejecting record never breaks the flow; warns once per session', async () => {
		const history = historyFake();
		history.record.rejects(new Error('disk full'));
		const deps = depsWithHistory(history);
		const controller = new DictationController(deps as unknown as ControllerDeps);
		await dictate(controller);
		await dictate(controller);
		assert.ok(deps.ui.setState.lastCall.calledWith('idle'));
		assert.strictEqual(deps.delivery.paste.callCount, 2);
		assert.strictEqual(deps.notifier.warn.withArgs(sinon.match(/history/)).callCount, 1);
	});

	test('a stalled record (never settles) is bounded: the flow still returns to idle', async () => {
		const history = historyFake();
		history.record.returns(new Promise<void>(() => {}));
		const deps = depsWithHistory(history);
		const controller = new DictationController(deps as unknown as ControllerDeps);
		await dictate(controller);
		assert.ok(deps.ui.setState.lastCall.calledWith('idle'));
		assert.ok(deps.notifier.warn.calledWithMatch(/timed out/));
		// and the next dictation is accepted
		await dictate(controller);
		assert.strictEqual(deps.delivery.paste.callCount, 2);
	});

	test('a stalled or failing target read never holds up stop_capture, and records nothing (Secure Input unknown)', async () => {
		for (const captureTarget of [
			sinon.stub().returns(new Promise<TargetApp | null>(() => {})),
			sinon.stub().rejects(new Error('ipc')),
		]) {
			const history = { ...historyFake(), captureTarget };
			const deps = depsWithHistory(history);
			await dictate(new DictationController(deps as unknown as ControllerDeps));
			assert.ok((deps.invoke as unknown as sinon.SinonStub).calledWith('stop_capture'));
			assert.strictEqual(deps.delivery.paste.called, true, 'the dictation itself is unaffected');
			assert.strictEqual(history.record.called, false);
		}
	});

	test('no usable app in front (Verba, no bundle id) but Secure Input on: nothing recorded', async () => {
		const history = historyFake({ bundleId: null, name: null, secureInput: true });
		const deps = depsWithHistory(history);
		await dictate(new DictationController(deps as unknown as ControllerDeps));
		assert.strictEqual(history.record.called, false);
	});

	test('Verba frontmost at stop + key prompt: focus counts as lost, transcript shown, not pasted (N4)', async () => {
		// The history window is open and focused while the user dictates: the
		// target read yields null, and VERBA-41's capture reads Verba (null pid).
		const { ports } = createFakePromptPorts({ targetPid: null, autoAnswer: 'dg-key' });
		const prompts = new KeyPromptCoordinator(ports);
		const deps = depsWithHistory(historyFake({ bundleId: null, name: null, secureInput: false }));
		deps.captureTarget.resolves(null);
		const deepgram = {
			...deps.deepgram,
			prepareApiKey: async (signal?: AbortSignal) => { await prompts.request('Deepgram API key', signal); },
		};
		const controller = new DictationController({
			...deps,
			deepgram,
			captureKeyPromptTarget: () => prompts.captureFlowTarget(),
			keyPromptFocusLost: () => prompts.takeFocusLost(),
		} as unknown as ControllerDeps);
		await dictate(controller);
		assert.strictEqual(deps.delivery.paste.called, false, 'never ⌘V into Verba');
		assert.ok(deps.ui.showTranscript.calledWith('cleaned text'));
		const e = recorded(deps.history);
		assert.strictEqual(e.delivery, 'shown');
		assert.strictEqual(e.targetBundleId, null);
	});
});
