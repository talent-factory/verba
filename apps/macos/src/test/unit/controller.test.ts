import * as assert from 'assert';
import * as sinon from 'sinon';

import type { DetectedSurface } from '@verba/core';
import { NoSpeechError } from '@verba/core';

import { DictationController, type CleanupMeta, type ControllerDeps } from '../../controller';
import type { StartTarget } from '../../startTarget';
import type { DeliveryPorts, Intent, PasteOutcome } from '../../delivery';
import { HUD_MESSAGES } from '../../visualization/messagePresentation';
import { KeyPromptCoordinator } from '../../keyPrompt';
import { createFakePromptPorts } from './fakeKeyPromptPorts';
import { useUiLanguage } from './uiLanguageHook';
import { TranscriptionSwitch, OFFLINE_SENTINEL } from '../../transcriptionSwitch';

/** A start target (VERBA-97) of this surface, in TextEdit. */
export function startTarget(surface: DetectedSurface): StartTarget {
	return { ...surface, id: 5, pid: 501, bundleId: 'com.apple.TextEdit', name: 'TextEdit' };
}

const AGENT_PANE = startTarget({ class: 'agent', agent: 'claude', paneId: 'pane-1' });

/** All-stub dependency set; individual tests override behavior as needed. */
export function createDeps() {
	const invoke = sinon.stub();
	invoke.withArgs('start_capture').resolves(undefined);
	invoke.withArgs('stop_capture').resolves('/tmp/rec.wav');
	// NOTE: 'has_accessibility_permission' is no longer invoked by the controller
	// directly — the check now lives in delivery.hasAccessibility() (only
	// consulted in deliver()'s paste branch). See the `delivery` fake below.

	return {
		deepgram: { transcribe: sinon.stub().resolves({ text: 'raw transcript', detectedLanguage: 'en' }) },
		cleanup: { process: sinon.stub().resolves('cleaned text') },
		notifier: {
			init: sinon.stub().resolves(),
			info: sinon.stub(),
			warn: sinon.stub(),
			error: sinon.stub(),
		},
		store: { init: sinon.stub().resolves() },
		invoke: invoke as unknown as ControllerDeps['invoke'],
		setDictationActive: sinon.stub(),
		// What is in front when a recording starts (VERBA-97).
		captureTarget: sinon.stub().resolves(startTarget({ class: 'generic' })),
		// Delivery routing (Task 5). Default surface is generic → the `paste` port
		// is the delivery target, mirroring the old blind `paste_text` behavior.
		delivery: {
			herdrSend: sinon.stub().resolves('delivered'),
			paste: sinon.stub().resolves('pasted'),
			hasAccessibility: sinon.stub().resolves(true),
		},
		ui: {
			setPhase: sinon.stub(),
			showTranscript: sinon.stub().resolves(),
			showAccessibilityOnboarding: sinon.stub().resolves(),
			setState: sinon.stub(),
			showMessage: sinon.stub(),
			showCleanupProgress: sinon.stub(),
			showTemplate: sinon.stub(),
		},
	};
}

/** Builds a controller from {@link createDeps}, applying per-test overrides. */
function makeController(overrides: Partial<ControllerDeps> = {}): DictationController {
	const deps = { ...createDeps(), ...overrides };
	return new DictationController(deps as unknown as ControllerDeps);
}

/** A macrotask flush, so queued async work (e.g. a fired arm timer) settles. */
const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

/**
 * {@link DeliveryPorts} for the {@link AGENT_PANE} target, which `deliver()` routes
 * through `herdrSend`; `onSend` observes the delivered text and resolved intent.
 */
function fakeAgentPorts(onSend: (text: string, intent: Intent) => void): DeliveryPorts {
	return {
		herdrSend: async (_paneId: string, text: string, submit: boolean): Promise<'delivered' | 'delivered-not-submitted'> => {
			onSend(text, submit ? 'submit' : 'insert');
			return 'delivered';
		},
		paste: async (): Promise<PasteOutcome> => 'pasted',
		hasAccessibility: async (): Promise<boolean> => false,
	};
}

/** Presses the hotkey twice: start recording, then stop-and-transcribe. */
async function dictate(controller: DictationController): Promise<void> {
	await controller.handleHotkey();
	await controller.handleHotkey();
}

suite('DictationController', () => {
	useUiLanguage('en');

	let deps: ReturnType<typeof createDeps>;
	let controller: DictationController;

	setup(() => {
		deps = createDeps();
		controller = new DictationController(deps as unknown as ControllerDeps);
	});

	test('first hotkey press starts capture and sets the recording phase', async () => {
		await controller.handleHotkey();

		assert.strictEqual((deps.invoke as unknown as sinon.SinonStub).calledWith('start_capture'), true);
		assert.strictEqual(deps.ui.setPhase.calledWithMatch(/Recording/), true);
	});

	test('start_capture failure surfaces as an error notification', async () => {
		(deps.invoke as unknown as sinon.SinonStub).withArgs('start_capture').rejects(new Error('no mic'));

		await controller.handleHotkey();

		assert.strictEqual(deps.notifier.error.calledWithMatch(/no mic/), true);
	});

	test('stop_capture failure surfaces as an error notification and resets to Idle', async () => {
		(deps.invoke as unknown as sinon.SinonStub).withArgs('stop_capture').rejects(new Error('capture broke'));

		await dictate(controller);

		assert.strictEqual(deps.notifier.error.calledWithMatch(/capture broke/), true);
		assert.strictEqual(deps.ui.setPhase.calledWith('Idle.'), true);
	});

	test('stop_capture that stalls (never settles) recovers to idle within the timeout', async () => {
		// Models the native capture thread hanging on cpal/CoreAudio stream teardown:
		// `invoke('stop_capture')` neither resolves nor rejects. Without the timeout this
		// froze the flow in "Transcribing…" forever with no error and no logs.
		(deps.invoke as unknown as sinon.SinonStub)
			.withArgs('stop_capture')
			.returns(new Promise<string>(() => {}));
		const stalled = new DictationController({
			...(deps as unknown as ControllerDeps),
			stopCaptureTimeoutMs: 10,
		});

		await dictate(stalled);

		assert.strictEqual(deps.notifier.error.calledWithMatch(/timed out/), true);
		assert.strictEqual(deps.ui.setPhase.calledWith('Idle.'), true);
		// Transcription/cleanup/delivery must never run when the recording can't be finalized.
		assert.strictEqual(deps.deepgram.transcribe.called, false);
		assert.strictEqual(deps.delivery.paste.called, false);
		// The flow must settle back to idle, never leaving the state stuck.
		const states = (deps.ui.setState as sinon.SinonStub).getCalls().map((c) => c.args[0]);
		assert.strictEqual(states[states.length - 1], 'idle');
	});

	test('stop_capture that RESOLVES after the timeout is consumed (no unhandledRejection)', async () => {
		// The abandoned recording finalizes late — after we've already timed out and
		// reset to idle. The late path must be swallowed: no transcription, no paste,
		// no unhandledRejection.
		const unhandled: unknown[] = [];
		const onUnhandled = (reason: unknown) => unhandled.push(reason);
		process.on('unhandledRejection', onUnhandled);
		try {
			(deps.invoke as unknown as sinon.SinonStub)
				.withArgs('stop_capture')
				.returns(new Promise<string>((resolve) => setTimeout(() => resolve('/tmp/late.wav'), 30)));
			const stalled = new DictationController({
				...(deps as unknown as ControllerDeps),
				stopCaptureTimeoutMs: 10,
			});

			await dictate(stalled);
			await new Promise((r) => setTimeout(r, 40));

			assert.strictEqual(deps.deepgram.transcribe.called, false);
			assert.strictEqual(deps.delivery.paste.called, false);
			assert.deepStrictEqual(unhandled, [], 'late stop_capture resolution must not escape');
		} finally {
			process.removeListener('unhandledRejection', onUnhandled);
		}
	});

	test('stop_capture that REJECTS after the timeout is consumed (no unhandledRejection)', async () => {
		const unhandled: unknown[] = [];
		const onUnhandled = (reason: unknown) => unhandled.push(reason);
		process.on('unhandledRejection', onUnhandled);
		try {
			(deps.invoke as unknown as sinon.SinonStub)
				.withArgs('stop_capture')
				.returns(new Promise<string>((_resolve, reject) => setTimeout(() => reject(new Error('late teardown error')), 30)));
			const stalled = new DictationController({
				...(deps as unknown as ControllerDeps),
				stopCaptureTimeoutMs: 10,
			});

			await dictate(stalled);
			await new Promise((r) => setTimeout(r, 40));

			assert.strictEqual(deps.notifier.error.calledWithMatch(/timed out/), true);
			assert.deepStrictEqual(unhandled, [], 'late stop_capture rejection must not escape');
		} finally {
			process.removeListener('unhandledRejection', onUnhandled);
		}
	});

	test('cleanup that RESOLVES after the timeout is ignored (raw transcript already used)', async () => {
		const unhandled: unknown[] = [];
		const onUnhandled = (reason: unknown) => unhandled.push(reason);
		process.on('unhandledRejection', onUnhandled);
		try {
			deps.cleanup.process = sinon.stub().returns(
				new Promise<string>((resolve) => setTimeout(() => resolve('cleaned LATE'), 30)),
			);
			const stalled = new DictationController({
				...(deps as unknown as ControllerDeps),
				cleanupTimeoutMs: 10,
			});

			await dictate(stalled);
			await new Promise((r) => setTimeout(r, 40));

			// Fell back to the raw transcript on timeout; the late cleaned value must not
			// be delivered, and must not surface as an unhandledRejection.
			assert.strictEqual(deps.delivery.paste.calledWith('raw transcript'), true);
			assert.strictEqual(deps.delivery.paste.calledWith('cleaned LATE'), false);
			assert.deepStrictEqual(unhandled, [], 'late cleanup resolution must not escape');
		} finally {
			process.removeListener('unhandledRejection', onUnhandled);
		}
	});

	test('transcription that stalls (never settles) recovers to idle+error within the timeout', async () => {
		// Models a hung Deepgram request: the promise neither resolves nor rejects.
		// Unlike cleanup there is no transcript to fall back to, so a transcription
		// timeout is a hard failure — recover to idle with an error, never freeze in
		// "Transcribing…". The abort must reach the provider so no API cost is wasted.
		let captured: AbortSignal | undefined;
		deps.deepgram.transcribe = sinon.stub().callsFake((_audioPath: string, signal?: AbortSignal) => {
			captured = signal;
			return new Promise<{ text: string; detectedLanguage?: string }>(() => {});
		});
		const stalled = new DictationController({
			...(deps as unknown as ControllerDeps),
			transcribeTimeoutMs: 10,
		});

		await dictate(stalled);

		assert.strictEqual(deps.notifier.error.calledWithMatch(/timed out/), true);
		assert.strictEqual(deps.ui.setPhase.calledWith('Idle.'), true);
		// A stalled transcription must never reach cleanup or delivery.
		assert.strictEqual(deps.cleanup.process.called, false);
		assert.strictEqual(deps.delivery.paste.called, false);
		assert.strictEqual(captured?.aborted, true, 'transcribe signal must be aborted on timeout');
		const states = (deps.ui.setState as sinon.SinonStub).getCalls().map((c) => c.args[0]);
		assert.strictEqual(states[states.length - 1], 'idle');
	});

	test('transcription that RESOLVES after the timeout is consumed (no unhandledRejection)', async () => {
		const unhandled: unknown[] = [];
		const onUnhandled = (reason: unknown) => unhandled.push(reason);
		process.on('unhandledRejection', onUnhandled);
		try {
			deps.deepgram.transcribe = sinon.stub().returns(
				new Promise<{ text: string }>((resolve) => setTimeout(() => resolve({ text: 'late transcript' }), 30)),
			);
			const stalled = new DictationController({
				...(deps as unknown as ControllerDeps),
				transcribeTimeoutMs: 10,
			});

			await dictate(stalled);
			await new Promise((r) => setTimeout(r, 40));

			// Timed out and abandoned; the late transcript must not drive cleanup/delivery.
			assert.strictEqual(deps.cleanup.process.called, false);
			assert.strictEqual(deps.delivery.paste.called, false);
			assert.deepStrictEqual(unhandled, [], 'late transcription resolution must not escape');
		} finally {
			process.removeListener('unhandledRejection', onUnhandled);
		}
	});

	test('transcription that resolves just under the timeout still proceeds to cleanup and delivery', async () => {
		deps.deepgram.transcribe = sinon.stub().returns(
			new Promise<{ text: string; detectedLanguage?: string }>((resolve) => setTimeout(() => resolve({ text: 'raw transcript', detectedLanguage: 'en' }), 5)),
		);
		const slow = new DictationController({
			...(deps as unknown as ControllerDeps),
			transcribeTimeoutMs: 50,
		});

		await dictate(slow);

		assert.strictEqual(deps.cleanup.process.calledOnce, true);
		assert.strictEqual(deps.delivery.paste.calledWith('cleaned text'), true);
		assert.strictEqual(deps.notifier.error.called, false);
	});

	test('API key is prepared outside the transcribe timeout (slow Keychain dialog / key prompt does not discard the recording)', async () => {
		// The key resolution waits on the user (macOS Keychain access dialog or the
		// key prompt) for longer than the transcribe timeout; it must not count.
		const prepareApiKey = sinon.stub().returns(new Promise<void>((resolve) => setTimeout(resolve, 30)));
		const transcribe = sinon.stub().resolves({ text: 'raw transcript', detectedLanguage: 'en' });
		const slowKey = new DictationController({
			...(deps as unknown as ControllerDeps),
			deepgram: { prepareApiKey, transcribe },
			transcribeTimeoutMs: 10,
		});

		await dictate(slowKey);

		assert.strictEqual(prepareApiKey.calledOnce, true);
		assert.strictEqual(prepareApiKey.calledBefore(transcribe), true);
		assert.strictEqual(deps.delivery.paste.calledWith('cleaned text'), true);
		assert.strictEqual(deps.notifier.error.called, false);
	});

	test('an API key preparation that never settles is bounded: error + Idle, hotkey usable again', async () => {
		// Unanswered Keychain dialog / key prompt: the promise never resolves.
		const transcribe = sinon.stub().resolves({ text: 'raw transcript' });
		const stuck = new DictationController({
			...(deps as unknown as ControllerDeps),
			deepgram: { prepareApiKey: sinon.stub().returns(new Promise<void>(() => {})), transcribe },
			keyPrepTimeoutMs: 10,
		});

		await dictate(stuck);

		assert.strictEqual(transcribe.called, false);
		assert.strictEqual(deps.notifier.error.calledWithMatch(/no API key available/), true);
		assert.strictEqual(deps.ui.setPhase.calledWith('Idle.'), true);
		// Back to idle: the next press starts a new recording.
		(deps.invoke as unknown as sinon.SinonStub).resetHistory();
		await stuck.handleHotkey();
		assert.strictEqual((deps.invoke as unknown as sinon.SinonStub).calledWith('start_capture'), true);
	});

	test('a failed API key preparation surfaces as an error and resets to Idle', async () => {
		const transcribe = sinon.stub().resolves({ text: 'raw transcript' });
		const noKey = new DictationController({
			...(deps as unknown as ControllerDeps),
			deepgram: { prepareApiKey: sinon.stub().rejects(new Error('Deepgram API key required for transcription.')), transcribe },
		});

		await dictate(noKey);

		assert.strictEqual(transcribe.called, false);
		assert.strictEqual(deps.notifier.error.calledWithMatch(/API key required/), true);
		assert.strictEqual(deps.ui.setPhase.calledWith('Idle.'), true);
	});

	// VERBA-40, finding 2: the key prompt outlived the 120s key-prep timeout.
	test('a key-prep timeout aborts the signal handed to prepareApiKey', async () => {
		let captured: AbortSignal | undefined;
		const transcribe = sinon.stub().resolves({ text: 'raw transcript' });
		const stuck = new DictationController({
			...(deps as unknown as ControllerDeps),
			deepgram: {
				prepareApiKey: (signal?: AbortSignal) => { captured = signal; return new Promise<void>(() => {}); },
				transcribe,
			},
			keyPrepTimeoutMs: 10,
		});

		await dictate(stuck);

		assert.strictEqual(captured?.aborted, true, 'prepareApiKey must be told to give up on timeout');
	});

	test('an unanswered key prompt leaves no form behind after the timeout, and a follow-up dictation shows at most one', async () => {
		// Stall case: the user never answers. Real coordinator, fake window ports.
		const fake = createFakePromptPorts();
		const prompts = new KeyPromptCoordinator(fake.ports);
		const transcribe = sinon.stub().resolves({ text: 'raw transcript' });
		const stuck = new DictationController({
			...(deps as unknown as ControllerDeps),
			deepgram: {
				prepareApiKey: async (signal?: AbortSignal) => {
					const key = await prompts.request('Deepgram API key', signal);
					if (!key) { throw new Error('Deepgram API key required for transcription.'); }
				},
				transcribe,
			},
			keyPrepTimeoutMs: 10,
		});

		await dictate(stuck);
		await tick();
		assert.strictEqual(fake.state.openForms, 0, 'no orphaned form after the timeout');
		assert.strictEqual(fake.state.verbaFocused, false, 'the Verba window gives focus back');

		await dictate(stuck);
		await tick();
		assert.strictEqual(fake.state.maxOpenForms, 1, 'a follow-up dictation never stacks a second form');
		assert.strictEqual(fake.state.openForms, 0);
		assert.strictEqual(transcribe.called, false);
	});

	// VERBA-40, finding 1: after a mid-flow key prompt the ⌘V landed in the Verba window.
	test('after a key prompt in the flow, the paste happens with focus back on the target app', async () => {
		const fake = createFakePromptPorts({ targetPid: 501 });
		const prompts = new KeyPromptCoordinator(fake.ports);
		let pastedWhileVerbaFocused: boolean | undefined;
		let pasteTarget: number | null | undefined;
		deps.delivery.paste = sinon.stub().callsFake(async () => {
			pastedWhileVerbaFocused = fake.state.verbaFocused;
			pasteTarget = fake.state.frontmostPid;
			return 'pasted';
		});
		const flow = new DictationController({
			...(deps as unknown as ControllerDeps),
			deepgram: {
				prepareApiKey: async (signal?: AbortSignal) => {
					const pending = prompts.request('Deepgram API key', signal);
					await tick();
					fake.answer('dg-key'); // the user types the key and clicks Save
					if (!(await pending)) { throw new Error('no key'); }
				},
				transcribe: sinon.stub().resolves({ text: 'raw transcript' }),
			},
			keyPromptFocusLost: () => prompts.takeFocusLost(),
		});

		await dictate(flow);

		assert.strictEqual(pastedWhileVerbaFocused, false, '⌘V must not go to the Verba window');
		assert.strictEqual(pasteTarget, 501);
		assert.strictEqual(deps.notifier.error.called, false);
	});

	// VERBA-41, finding 1: the real trigger is a denied macOS Keychain access
	// dialog — by the time the key prompt opens, Verba (or SecurityAgent) is
	// frontmost, not the app the user dictated into.
	test('the paste target is the app captured at flow start, even if Verba is frontmost when the key prompt opens', async () => {
		const fake = createFakePromptPorts({ targetPid: 501 });
		const prompts = new KeyPromptCoordinator(fake.ports);
		let pasteTarget: number | null | undefined;
		deps.delivery.paste = sinon.stub().callsFake(async () => {
			pasteTarget = fake.state.verbaFocused ? null : fake.state.frontmostPid;
			return 'pasted';
		});
		const flow = new DictationController({
			...(deps as unknown as ControllerDeps),
			deepgram: {
				prepareApiKey: async (signal?: AbortSignal) => {
					fake.state.verbaFocused = true; // the denied Keychain dialog left Verba frontmost
					const pending = prompts.request('Deepgram API key', signal);
					await tick();
					fake.answer('dg-key');
					if (!(await pending)) { throw new Error('no key'); }
				},
				transcribe: sinon.stub().resolves({ text: 'raw transcript' }),
			},
			keyPromptFocusLost: () => prompts.takeFocusLost(),
			captureKeyPromptTarget: () => prompts.captureFlowTarget(),
		});

		await dictate(flow);

		assert.deepStrictEqual(fake.state.restored, [501]);
		assert.strictEqual(pasteTarget, 501, '⌘V goes to the app the user dictated into');
		assert.strictEqual(deps.ui.showTranscript.called, false);
	});

	test('the key-prompt target is captured before the recording is stopped (before any Keychain dialog)', async () => {
		const order: string[] = [];
		deps.invoke = sinon.stub().callsFake(async (cmd: string) => {
			order.push(cmd);
			return cmd === 'stop_capture' ? '/tmp/a.wav' : undefined;
		});
		const flow = new DictationController({
			...(deps as unknown as ControllerDeps),
			deepgram: {
				prepareApiKey: async () => { order.push('prepareApiKey'); },
				transcribe: sinon.stub().resolves({ text: 'raw transcript' }),
			},
			captureKeyPromptTarget: async () => { order.push('captureKeyPromptTarget'); },
		});

		await dictate(flow);

		const at = (name: string) => order.indexOf(name);
		assert.ok(at('captureKeyPromptTarget') >= 0, 'the target is captured');
		assert.ok(at('captureKeyPromptTarget') < at('stop_capture'), `captured before stop_capture: ${order.join(', ')}`);
		assert.ok(at('stop_capture') < at('prepareApiKey'));
	});

	test('a failing key-prompt target capture never skips stop_capture (the microphone must not keep recording)', async () => {
		const flow = new DictationController({
			...(deps as unknown as ControllerDeps),
			captureKeyPromptTarget: async () => { throw new Error('capture failed'); },
		});

		await dictate(flow);

		const invoke = deps.invoke as unknown as sinon.SinonStub;
		assert.strictEqual(invoke.calledWith('stop_capture'), true);
		assert.strictEqual(deps.delivery.paste.calledWith('cleaned text'), true, 'the dictation still completes');
		assert.strictEqual(deps.notifier.error.called, false);
	});

	test('if focus could not be handed back after a key prompt, nothing is pasted blindly: the transcript is shown instead', async () => {
		const flow = new DictationController({
			...(deps as unknown as ControllerDeps),
			keyPromptFocusLost: async () => true,
		});

		await dictate(flow);

		assert.strictEqual(deps.delivery.paste.called, false);
		assert.strictEqual(deps.delivery.herdrSend.called, false);
		assert.strictEqual(deps.ui.showTranscript.calledWith('cleaned text'), true);
		assert.strictEqual(deps.notifier.warn.calledWithMatch(/focus/), true);
	});

	// Code review on PR #62: the Anthropic key prompt ran inside the 30s cleanup
	// budget; a timeout closed it mid-typing and sent the rest of the key (and
	// Enter) to the target app. The key is now prepared before the cleanup timeout.
	test('the cleanup key is prepared outside the cleanup timeout (a slow answer still gets cleanup)', async () => {
		const prepareApiKey = sinon.stub().returns(new Promise<void>((resolve) => setTimeout(resolve, 30)));
		const process = sinon.stub().resolves('cleaned text');
		const flow = new DictationController({
			...(deps as unknown as ControllerDeps),
			cleanup: { prepareApiKey, process } as unknown as ControllerDeps['cleanup'],
			cleanupTimeoutMs: 10,
		});

		await dictate(flow);

		assert.strictEqual(prepareApiKey.calledBefore(process), true);
		assert.strictEqual(deps.delivery.paste.calledWith('cleaned text'), true);
	});

	test('a cancelled or failed cleanup key skips cleanup and pastes the raw transcript', async () => {
		const process = sinon.stub().resolves('cleaned text');
		const flow = new DictationController({
			...(deps as unknown as ControllerDeps),
			cleanup: {
				prepareApiKey: sinon.stub().rejects(new Error('Anthropic API key required for post-processing.')),
				process,
			} as unknown as ControllerDeps['cleanup'],
		});

		await dictate(flow);

		assert.strictEqual(process.called, false);
		assert.strictEqual(deps.delivery.paste.calledWith('raw transcript'), true);
		assert.strictEqual(deps.notifier.warn.calledWithMatch(/cleanup skipped.*API key required/), true);
	});

	test('an unanswered cleanup key prompt is bounded, dismissed, and focus is back before the raw paste (stall case)', async () => {
		const fake = createFakePromptPorts({ targetPid: 610 });
		const prompts = new KeyPromptCoordinator(fake.ports);
		let pastedWhileVerbaFocused: boolean | undefined;
		deps.delivery.paste = sinon.stub().callsFake(async () => {
			pastedWhileVerbaFocused = fake.state.verbaFocused;
			return 'pasted';
		});
		const process = sinon.stub().resolves('cleaned text');
		const flow = new DictationController({
			...(deps as unknown as ControllerDeps),
			cleanup: {
				prepareApiKey: async (signal?: AbortSignal) => {
					if (!(await prompts.request('Anthropic API key', signal))) { throw new Error('Anthropic API key required for post-processing.'); }
				},
				process,
			} as unknown as ControllerDeps['cleanup'],
			keyPrepTimeoutMs: 10,
			keyPromptFocusLost: () => prompts.takeFocusLost(),
		});

		await dictate(flow);

		assert.strictEqual(fake.state.openForms, 0, 'no orphaned Anthropic form');
		assert.strictEqual(process.called, false);
		assert.strictEqual(deps.delivery.paste.calledWith('raw transcript'), true);
		assert.strictEqual(pastedWhileVerbaFocused, false);
		assert.strictEqual(deps.notifier.warn.calledWithMatch(/cleanup skipped/), true);
		assert.strictEqual(deps.notifier.error.called, false, 'a missing cleanup key is not a dictation failure');
	});

	test('a focus-lost flag left by an earlier failed flow does not block the next paste', async () => {
		const flags = [true, false]; // flow start: stale true; delivery: false
		const flow = new DictationController({
			...(deps as unknown as ControllerDeps),
			keyPromptFocusLost: async () => flags.shift() ?? false,
		});

		await dictate(flow);

		assert.strictEqual(deps.delivery.paste.calledWith('cleaned text'), true);
	});

	test('init initializes the store', async () => {
		await controller.init();

		assert.strictEqual(deps.store.init.calledOnce, true);
	});

	test('happy path: cleans the transcript, pastes it, and keeps the window hidden', async () => {
		await dictate(controller);

		assert.strictEqual(deps.cleanup.process.calledOnce, true);
		assert.strictEqual(deps.cleanup.process.firstCall.args[0], 'raw transcript');
		assert.deepStrictEqual(deps.cleanup.process.firstCall.args[1], { detectedLanguage: 'en' });
		assert.strictEqual(deps.delivery.paste.calledWith('cleaned text'), true);
		assert.strictEqual(deps.notifier.info.calledWithMatch(/pasted/i), true);
		assert.strictEqual(deps.ui.showTranscript.called, false);
		assert.strictEqual(deps.ui.setPhase.calledWith('Idle.'), true);
	});

	test('toggles the run-loop heartbeat on when the flow starts and off when it ends', async () => {
		await dictate(controller);
		const stub = deps.setDictationActive as sinon.SinonStub;
		assert.deepStrictEqual(
			stub.getCalls().map(c => c.args[0]),
			[true, false],
			'heartbeat is enabled for the transcribe/deliver span, then disabled',
		);
	});

	test('secure input → warns to paste manually, keeps text on clipboard, no "pasted" info', async () => {
		// Secure Event Input swallowed the ⌘V; deliver left the transcript on the
		// clipboard and reported 'secure-input'. The user must be told to paste
		// manually rather than see a misleading "pasted" confirmation.
		deps.delivery.paste.resolves('secure-input');

		await dictate(controller);

		assert.strictEqual(deps.notifier.warn.calledWithMatch(/Secure Input/), true);
		assert.strictEqual(deps.notifier.info.calledWithMatch(/pasted/i), false);
		assert.strictEqual(deps.ui.showTranscript.called, false);
		assert.strictEqual(deps.ui.setPhase.calledWith('Idle.'), true);
	});

	test('cleanup failure falls back to pasting the raw transcript with a warning', async () => {
		deps.cleanup.process.rejects(new Error('Anthropic API key required for post-processing.'));

		await dictate(controller);

		assert.strictEqual(deps.notifier.warn.calledWithMatch(/raw transcript/), true);
		assert.strictEqual(deps.delivery.paste.calledWith('raw transcript'), true);
		assert.strictEqual(deps.notifier.error.called, false);
	});

	test('cleanup that stalls (never settles) still pastes the raw transcript within the timeout', async () => {
		// Models a hung Anthropic request: the promise neither resolves nor rejects.
		// Without the timeout this would freeze the flow in "Processing…" forever;
		// the fallback only ever fired on a thrown error, never on a stall.
		let captured: AbortSignal | undefined;
		deps.cleanup.process = sinon.stub().callsFake(
			(_input: string, _ctx: unknown, signal?: AbortSignal) => {
				captured = signal;
				return new Promise<string>(() => {});
			},
		);
		const stalled = new DictationController({
			...(deps as unknown as ControllerDeps),
			cleanupTimeoutMs: 10,
		});

		await dictate(stalled);

		assert.strictEqual(deps.notifier.warn.calledWithMatch(/timed out/), true);
		assert.strictEqual(deps.delivery.paste.calledWith('raw transcript'), true);
		assert.strictEqual(deps.notifier.error.called, false);
		// The timeout aborts the underlying request so no API cost is wasted on a
		// result we've already discarded.
		assert.strictEqual(captured?.aborted, true, 'cleanup signal must be aborted on timeout');
		// The flow must still settle back to idle, never leaving the state stuck.
		const states = (deps.ui.setState as sinon.SinonStub).getCalls().map((c) => c.args[0]);
		assert.strictEqual(states[states.length - 1], 'idle');
	});

	test('cleanup progress reaches the HUD while processing, throttled; a reset to 0 always passes (VERBA-66)', async () => {
		deps.cleanup.process = sinon.stub().callsFake(
			async (_t: string, _c: unknown, _s: unknown, _m: unknown, onProgress?: (chars: number) => void) => {
				assert.ok(onProgress, 'the single dictation passes a progress callback');
				onProgress(12);
				onProgress(40); // within the throttle interval → dropped
				onProgress(0); // local model took over → plain label, never dropped
				return 'cleaned text';
			},
		);

		await dictate(controller);

		const shown = deps.ui.showCleanupProgress.getCalls().map((c) => c.args[0]);
		assert.deepStrictEqual(shown, [12, 0]);
		assert.strictEqual(deps.delivery.paste.calledWith('cleaned text'), true);
	});

	test('progress arriving after a cleanup timeout never brings the processing pill back (VERBA-66)', async () => {
		let report: ((chars: number) => void) | undefined;
		deps.cleanup.process = sinon.stub().callsFake(
			(_t: string, _c: unknown, _s: unknown, _m: unknown, onProgress?: (chars: number) => void) => {
				report = onProgress;
				return new Promise<string>(() => {});
			},
		);
		const stalled = new DictationController({
			...(deps as unknown as ControllerDeps),
			cleanupTimeoutMs: 10,
		});

		await dictate(stalled);
		report?.(99);

		assert.strictEqual(deps.ui.showCleanupProgress.called, false);
		assert.strictEqual(deps.delivery.paste.calledWith('raw transcript'), true);
	});

	test('a throwing progress display never breaks the cleanup (VERBA-66)', async () => {
		deps.ui.showCleanupProgress.throws(new Error('ipc gone'));
		deps.cleanup.process = sinon.stub().callsFake(
			async (_t: string, _c: unknown, _s: unknown, _m: unknown, onProgress?: (chars: number) => void) => {
				onProgress?.(5);
				return 'cleaned text';
			},
		);

		await dictate(controller);

		assert.strictEqual(deps.delivery.paste.calledWith('cleaned text'), true);
	});

	test('cleanup that rejects AFTER the timeout does not leak an unhandledRejection', async () => {
		// The abandoned request settles late (e.g. the abort or a delayed API
		// error surfaces after we've already fallen back). It must be consumed,
		// not surface as an unhandledRejection that could crash/log-spam the host.
		const unhandled: unknown[] = [];
		const onUnhandled = (reason: unknown) => unhandled.push(reason);
		process.on('unhandledRejection', onUnhandled);
		try {
			deps.cleanup.process = sinon.stub().returns(
				new Promise<string>((_resolve, reject) =>
					setTimeout(() => reject(new Error('late API failure')), 30),
				),
			);
			const stalled = new DictationController({
				...(deps as unknown as ControllerDeps),
				cleanupTimeoutMs: 10,
			});

			await dictate(stalled);
			// Give the late rejection time to fire against the already-elapsed timeout.
			await new Promise((resolve) => setTimeout(resolve, 40));

			assert.strictEqual(deps.delivery.paste.calledWith('raw transcript'), true);
			assert.deepStrictEqual(unhandled, [], 'no unhandledRejection may escape the timeout wrapper');
		} finally {
			process.removeListener('unhandledRejection', onUnhandled);
		}
	});

	test('cleanup that resolves just under the timeout still uses the CLEANED text', async () => {
		// A slow-but-valid cleanup (resolves before the deadline) must not be
		// mistaken for a stall: the cleaned text wins, not the raw fallback.
		deps.cleanup.process = sinon.stub().returns(
			new Promise<string>((resolve) => setTimeout(() => resolve('cleaned text'), 5)),
		);
		const slow = new DictationController({
			...(deps as unknown as ControllerDeps),
			cleanupTimeoutMs: 50,
		});

		await dictate(slow);

		assert.strictEqual(deps.delivery.paste.calledWith('cleaned text'), true);
		assert.strictEqual(deps.notifier.warn.called, false);
	});

	test('missing Accessibility permission (paste path) shows onboarding + transcript window, never pastes', async () => {
		// Accessibility is now gated inside deliver()'s paste branch (via
		// delivery.hasAccessibility), not an upfront controller check — this
		// default surface is 'generic', so it goes through the paste branch.
		deps.delivery.hasAccessibility = sinon.stub().resolves(false);

		await dictate(controller);

		assert.strictEqual(deps.ui.showAccessibilityOnboarding.calledOnce, true);
		assert.strictEqual(deps.ui.showTranscript.calledWith('cleaned text'), true);
		assert.strictEqual(deps.delivery.paste.called, false);
	});

	test('missing Accessibility permission does NOT block herdr delivery — agent+paneId delivers with no onboarding', async () => {
		// This is the G1 fix: an agent pane is delivered to natively via the
		// herdr CLI and needs no Accessibility permission — only the paste
		// fallback does. A fresh install without Accessibility must still be
		// able to use the agent-native path.
		deps.captureTarget.resolves(AGENT_PANE);
		deps.delivery.herdrSend = sinon.stub().resolves('delivered');
		deps.delivery.hasAccessibility = sinon.stub().resolves(false);

		await dictate(controller);

		assert.strictEqual(deps.delivery.herdrSend.called, true, 'herdr delivery happened');
		assert.strictEqual(deps.ui.showAccessibilityOnboarding.called, false, 'no onboarding on the herdr path');
		assert.strictEqual(deps.delivery.paste.called, false, 'paste must not run for a herdr delivery');
		assert.strictEqual(deps.notifier.info.calledWithMatch(/^Verba: inserted\.$/), true, 'a success notification fired (insert intent)');
	});

	test('needs-accessibility is not treated as a delivery failure — no error, no deliveryFailed HUD message', async () => {
		deps.delivery.hasAccessibility = sinon.stub().resolves(false);

		await dictate(controller);

		assert.strictEqual(deps.notifier.error.called, false, 'needs-accessibility is onboarding, not a failure');
		assert.ok(deps.ui.showMessage.notCalled, 'no deliveryFailed HUD message for needs-accessibility');
	});

	test('delivery failure falls back to showing the transcript in the window', async () => {
		deps.delivery.paste.rejects(new Error('Paste failed: could not create event source'));

		await dictate(controller);

		assert.strictEqual(deps.notifier.error.calledWithMatch(/delivery failed/i), true);
		assert.strictEqual(deps.ui.showTranscript.calledWith('cleaned text'), true);
	});

	test('cleanup failure + missing Accessibility still surfaces the RAW transcript in the window', async () => {
		deps.cleanup.process.rejects(new Error('Anthropic API key required for post-processing.'));
		deps.delivery.hasAccessibility = sinon.stub().resolves(false);

		await dictate(controller);

		assert.strictEqual(deps.notifier.warn.calledWithMatch(/raw transcript/), true);
		assert.strictEqual(deps.ui.showTranscript.calledWith('raw transcript'), true);
	});

	test('cleanup failure + delivery failure still surfaces the RAW transcript in the window', async () => {
		deps.cleanup.process.rejects(new Error('overloaded'));
		deps.delivery.paste.rejects(new Error('Paste failed'));

		await dictate(controller);

		assert.strictEqual(deps.ui.showTranscript.calledWith('raw transcript'), true);
		assert.strictEqual(deps.notifier.error.calledWithMatch(/delivery failed/i), true);
	});

	test('ignores a hotkey press while transcription is already in flight', async () => {
		// stop_capture never resolves → the controller stays in the transcribing
		// state; a third press must not start a new recording or re-enter the flow.
		let releaseStop: () => void = () => {};
		(deps.invoke as unknown as sinon.SinonStub).withArgs('stop_capture')
			.returns(new Promise<string>((resolve) => { releaseStop = () => resolve('/tmp/rec.wav'); }));

		await controller.handleHotkey(); // start recording
		const stop = controller.handleHotkey(); // stop → enters transcribing, awaits stop_capture
		await controller.handleHotkey(); // should be ignored (busy)

		assert.strictEqual(
			(deps.invoke as unknown as sinon.SinonStub).withArgs('start_capture').callCount,
			1,
			'start_capture must only have been called once',
		);
		releaseStop();
		await stop;
	});

	test('emits setState across the dictation lifecycle', async () => {
		await dictate(controller);

		const states = (deps.ui.setState as sinon.SinonStub).getCalls().map((c) => c.args[0]);
		assert.deepStrictEqual(states, ['recording', 'transcribing', 'processing', 'idle']);
	});

	test('on a failing dictation, the last setState call is still idle', async () => {
		(deps.invoke as unknown as sinon.SinonStub).withArgs('stop_capture').rejects(new Error('capture broke'));

		await dictate(controller);

		const states = (deps.ui.setState as sinon.SinonStub).getCalls().map((c) => c.args[0]);
		assert.strictEqual(states[states.length - 1], 'idle');
	});

	test('short tap (release before threshold) never records', async () => {
		let armed: (() => void) | null = null;
		const started: string[] = [];
		const invoke = (async (cmd: string) => {
			started.push(cmd);
			return undefined;
		}) as unknown as ControllerDeps['invoke'];
		const c = makeController({
			schedule: (fn) => {
				armed = fn;
				return () => {
					armed = null;
				};
			},
			invoke,
		});

		await c.handlePttDown('insert');
		await c.handlePttUp(); // released before the arm timer fired

		assert.ok(armed === null, 'arm timer was cancelled');
		assert.ok(!started.includes('start_capture'), 'no recording started');
	});

	test('hold past threshold records, release delivers with the held intent', async () => {
		let armed: (() => void) | null = null;
		const delivered: Array<{ text: string; intent: string }> = [];
		const c = makeController({
			schedule: (fn) => {
				armed = fn;
				return () => {};
			},
			captureTarget: async () => AGENT_PANE,
			delivery: fakeAgentPorts((text, intent) => delivered.push({ text, intent })),
		});

		await c.handlePttDown('submit');
		armed!(); // threshold elapsed → begins recording
		await tick();
		await c.handlePttUp(); // stop → transcribe → cleanup → deliver
		await tick();

		assert.equal(delivered.at(-1)?.intent, 'submit');
	});

	test('toggle-driven stop after a PTT submit hold delivers as insert, not the stale held intent', async () => {
		// A PTT right-Option (submit) hold that is stopped via the toggle hotkey
		// (Ctrl+Alt+D) — instead of releasing the held key via handlePttUp — must
		// not let stopAndTranscribe read the stale `this.intent === 'submit'` set
		// by handlePttDown. That would fire an unintended Enter into the focused
		// agent pane. A toggle-driven stop always delivers as 'insert'.
		let armed: (() => void) | null = null;
		const delivered: Array<{ text: string; intent: string }> = [];
		const c = makeController({
			schedule: (fn) => {
				armed = fn;
				return () => {};
			},
			captureTarget: async () => AGENT_PANE,
			delivery: fakeAgentPorts((text, intent) => delivered.push({ text, intent })),
		});

		await c.handlePttDown('submit');
		armed!(); // threshold elapsed → begins recording
		await tick();
		await c.handleHotkey(); // toggle stop, NOT handlePttUp — must not honor held 'submit'
		await tick();

		assert.equal(delivered.at(-1)?.intent, 'insert');
	});

	test('herdr delivery + submit intent → "Verba: sent." (G2: herdr truly fires the submit Enter)', async () => {
		const deps = createDeps();
		deps.captureTarget.resolves(AGENT_PANE);
		deps.delivery.herdrSend = sinon.stub().resolves('delivered');
		let armed: (() => void) | null = null;
		const controller = new DictationController({
			...deps,
			schedule: (fn: () => void) => { armed = fn; return () => {}; },
		} as unknown as ControllerDeps);

		await controller.handlePttDown('submit');
		armed!(); // threshold elapsed → begins recording
		await tick();
		await controller.handlePttUp(); // stop → transcribe → cleanup → deliver as 'submit'
		await tick();

		assert.strictEqual(deps.notifier.info.calledWithMatch(/^Verba: sent\.$/), true);
	});

	test('herdr delivery + insert intent → "Verba: inserted." (not "sent")', async () => {
		const deps = createDeps();
		deps.captureTarget.resolves(AGENT_PANE);
		deps.delivery.herdrSend = sinon.stub().resolves('delivered');
		const controller = new DictationController(deps as unknown as ControllerDeps);

		await dictate(controller); // handleHotkey always delivers as 'insert'

		assert.strictEqual(deps.notifier.info.calledWithMatch(/^Verba: inserted\.$/), true);
		assert.strictEqual(deps.notifier.info.calledWithMatch(/sent/i), false);
	});

	test('non-agent (paste) delivery + submit intent → HUD "Inserted, not sent", NEVER "sent" (G2, VERBA-58)', async () => {
		// deliver() skips the Enter on a non-agent surface even for a submit
		// intent, so nothing was actually submitted — the controller must not
		// over-claim "sent", and since `info` is log-only (VERBA-52) the HUD
		// must say that nothing was sent. No banner: it is not an error.
		const deps = createDeps(); // default surface: 'generic' → paste path
		let armed: (() => void) | null = null;
		const controller = new DictationController({
			...deps,
			schedule: (fn: () => void) => { armed = fn; return () => {}; },
		} as unknown as ControllerDeps);

		await controller.handlePttDown('submit');
		armed!(); // threshold elapsed → begins recording
		await tick();
		await controller.handlePttUp(); // stop → transcribe → cleanup → deliver as 'submit'
		await tick();

		assert.strictEqual(deps.notifier.info.calledWithMatch(/not sent/), true, 'the log says not sent');
		assert.strictEqual(deps.notifier.info.calledWithMatch(/^Verba: sent\.$/), false, 'never claim sent when nothing was submitted');
		assert.ok(deps.ui.showMessage.calledOnceWithExactly(HUD_MESSAGES.submitSkipped), 'the HUD says inserted, not sent');
		assert.strictEqual(deps.notifier.warn.called, false, 'no banner');
		assert.strictEqual(deps.notifier.error.called, false, 'not an error');
		assert.strictEqual(deps.ui.showTranscript.called, false, 'the text was pasted');
	});

	test('insert on a non-agent surface shows no HUD message (only submit gets the hint)', async () => {
		const deps = createDeps(); // default surface: 'generic' → paste path
		const controller = new DictationController(deps as unknown as ControllerDeps);

		await dictate(controller); // handleHotkey always delivers as 'insert'

		assert.ok(deps.ui.showMessage.notCalled);
		assert.strictEqual(deps.notifier.info.calledWithMatch(/^Verba: pasted\.$/), true);
	});

	test('handleHotkey cancels a pending PTT arm instead of racing it into a second start', async () => {
		// A PTT hold that hasn't crossed the threshold yet leaves `arming` set.
		// `handleHotkey` must disarm it (cancel the scheduled timer) before doing
		// its own idle→start, so the (now-cancelled) arm timer can never fire
		// later and start a second, unwanted recording. Unlike a real scheduler
		// (setTimeout/clearTimeout), this mock keeps a live reference to the armed
		// callback so the test can invoke it *after* cancellation — proving the
		// cancel-guard itself (not just the scheduler's own semantics) is what
		// stops a late fire from starting a second recording.
		let armFn: (() => void) | null = null;
		let cancelled = false;
		const started: string[] = [];
		const invoke = (async (cmd: string) => {
			started.push(cmd);
			if (cmd === 'has_accessibility_permission') { return true; }
			if (cmd === 'stop_capture') { return '/tmp/rec.wav'; }
			return undefined;
		}) as unknown as ControllerDeps['invoke'];
		const c = makeController({
			invoke,
			schedule: (fn) => { armFn = fn; return () => { cancelled = true; }; },
		});

		await c.handlePttDown('insert'); // arms; hold not yet elapsed
		await c.handleHotkey(); // idle → start; must cancel the pending arm first

		assert.strictEqual(cancelled, true, 'a pending PTT arm must be cancelled by handleHotkey');

		// Simulate the timer firing anyway (the one thing a real scheduler would
		// never let happen once cancelled). If `handleHotkey`'s cancel-guard is
		// removed, this late fire calls `beginRecording()` again and doubles
		// `start_capture` — so this assertion only holds while the guard exists.
		armFn!();
		await tick();

		assert.strictEqual(
			started.filter((cmd) => cmd === 'start_capture').length,
			1,
			'only handleHotkey\'s own start may call start_capture; a late fire of the cancelled arm must never start a second one',
		);
	});

	test('a PTT release that races an in-flight start_capture is deferred, not dropped', async () => {
		// Models the window `beginRecording` guards with `startInFlight`/`pendingStop`:
		// the hold crosses the threshold (arm fires) and `start_capture` is still
		// pending when the key is released. The release must be remembered and
		// honored once the start settles — not lost.
		let armFn: (() => void) | null = null;
		let resolveStart: (() => void) | null = null;
		const invoke = sinon.stub();
		invoke.withArgs('start_capture').returns(new Promise<void>((resolve) => { resolveStart = resolve; }));
		invoke.withArgs('stop_capture').resolves('/tmp/rec.wav');
		invoke.withArgs('has_accessibility_permission').resolves(true);

		const delivered: Array<{ text: string; intent: string }> = [];
		const c = makeController({
			invoke: invoke as unknown as ControllerDeps['invoke'],
			schedule: (fn) => { armFn = fn; return () => { armFn = null; }; },
			captureTarget: async () => AGENT_PANE,
			delivery: fakeAgentPorts((text, intent) => delivered.push({ text, intent })),
		});

		await c.handlePttDown('insert'); // arms; hold not yet elapsed
		armFn!(); // threshold elapsed → beginRecording() starts; start_capture is now in flight
		await c.handlePttUp(); // release races the in-flight start → deferred via pendingStop, not dropped

		assert.strictEqual(
			invoke.withArgs('stop_capture').called,
			false,
			'stop_capture must not fire until start_capture has resolved',
		);

		resolveStart!();
		await tick();
		await tick();

		assert.strictEqual(
			invoke.withArgs('stop_capture').callCount,
			1,
			'the deferred release must still trigger exactly one stop_capture — never lost, never doubled',
		);
		assert.strictEqual(delivered.length, 1, 'the deferred release must still complete delivery');
	});

	test('secure-input delivery mirrors the ⌘V message onto the HUD (in addition to the notification)', async () => {
		let fire: (() => void) | null = null;
		const deps = createDeps();
		deps.delivery.paste = sinon.stub().resolves('secure-input');
		const controller = new DictationController({
			...deps,
			schedule: (fn: () => void) => { fire = fn; return () => {}; },
		} as unknown as ControllerDeps);

		await dictate(controller);

		assert.ok(deps.ui.showMessage.calledOnceWithExactly(HUD_MESSAGES.secureInput), 'HUD shows the ⌘V message');
		assert.ok(deps.notifier.warn.called, 'the notification still fires (mirror, not replacement)');
		// finally did NOT stomp the message with an immediate idle:
		assert.ok(!deps.ui.setState.getCalls().some((c) => c.args[0] === 'idle'), 'no immediate idle while message pending');
		// after HUD_MESSAGE_MS elapses, the HUD hides:
		assert.ok(fire, 'a hide timer was scheduled');
		// `fire!()` doesn't typecheck here: TS's control-flow narrowing for a `let`
		// only ever assigned inside a nested closure (`schedule`'s callback) treats
		// the post-assert type as `never` (a known TS CFA limitation), so `!`
		// (NonNullable<never> = never) can't be called. A cast sidesteps the bug —
		// `never` is a subtype of everything, so the assertion trivially holds —
		// without weakening the runtime check (`assert.ok` above already did that).
		(fire as () => void)();
		assert.ok(deps.ui.setState.calledWith('idle'), 'HUD hides after the message timeout');
	});

	test('empty dictation (NoSpeechError) mirrors "Keine Sprache erkannt" onto the HUD', async () => {
		const deps = createDeps();
		deps.deepgram.transcribe = sinon.stub().rejects(new NoSpeechError('No speech detected in recording.'));
		const controller = new DictationController({
			...deps,
			schedule: (fn: () => void) => { void fn; return () => {}; },
		} as unknown as ControllerDeps);

		await dictate(controller);

		assert.ok(deps.ui.showMessage.calledOnceWithExactly(HUD_MESSAGES.noSpeech), 'HUD shows the no-speech message');
		assert.ok(deps.notifier.error.called, 'the error notification still fires');
	});

	test('a non-NoSpeech error (e.g. transcription failure) does NOT surface a HUD message', async () => {
		const deps = createDeps();
		deps.deepgram.transcribe = sinon.stub().rejects(new Error('Transcription failed: 401'));
		const controller = new DictationController(deps as unknown as ControllerDeps);

		await dictate(controller);

		assert.ok(deps.ui.showMessage.notCalled, 'no HUD message for a generic error');
		assert.ok(deps.notifier.error.called, 'but the error notification fires');
	});

	test('delivery failure mirrors "Zustellung fehlgeschlagen" onto the HUD', async () => {
		const deps = createDeps();
		deps.delivery.paste = sinon.stub().rejects(new Error('paste boom'));
		const controller = new DictationController({
			...deps,
			schedule: (fn: () => void) => { void fn; return () => {}; },
		} as unknown as ControllerDeps);

		await dictate(controller);

		assert.ok(deps.ui.showMessage.calledOnceWithExactly(HUD_MESSAGES.deliveryFailed), 'HUD shows the delivery-failed message');
		assert.ok(deps.notifier.error.called, 'the error notification still fires');
	});

	test('not-submitted delivery warns the user but never treats it as a failure', async () => {
		// The text landed (herdr send-text, or paste) but the Enter/submit step
		// failed. This is NOT a delivery failure: no error notification, no
		// transcript window, no HUD message — the warn banner suffices.
		const deps = createDeps();
		deps.delivery.herdrSend = sinon.stub().resolves('delivered-not-submitted');
		deps.captureTarget.resolves(AGENT_PANE);
		const controller = new DictationController({
			...deps,
			schedule: (fn: () => void) => { void fn; return () => {}; },
		} as unknown as ControllerDeps);

		await dictate(controller);

		assert.ok(deps.notifier.warn.calledWithMatch(/not submitted|press enter/i), 'the user is told to press Enter manually');
		assert.strictEqual(deps.notifier.error.called, false, 'not-submitted is not an error');
		assert.strictEqual(deps.ui.showTranscript.called, false, 'the text landed — no need to fall back to the window');
		assert.ok(deps.ui.showMessage.notCalled, 'no HUD message for not-submitted (the warn banner says it)');
	});

	test('a normal paste surfaces NO HUD message and idles immediately', async () => {
		const deps = createDeps(); // default: paste resolves 'pasted'
		const controller = new DictationController(deps as unknown as ControllerDeps);

		await dictate(controller);

		assert.ok(deps.ui.showMessage.notCalled, 'no HUD message on the happy path');
		assert.ok(deps.ui.setState.calledWith('idle'), 'idles immediately');
	});

	test('an offline fallback to local whisper is shown on the HUD after delivery (VERBA-17)', async () => {
		const deps = createDeps();
		deps.deepgram.transcribe = sinon.stub().resolves({ text: 'hello', offlineFallback: true });
		const controller = new DictationController(deps as unknown as ControllerDeps);

		await dictate(controller);

		assert.ok(deps.delivery.paste.calledOnce, 'the locally transcribed text is still delivered');
		assert.ok(deps.ui.showMessage.calledOnceWithExactly(HUD_MESSAGES.offlineFallback));
	});

	test('a local cleanup says on the HUD that only the simplified cleanup ran (VERBA-15)', async () => {
		const deps = createDeps();
		deps.cleanup.process = sinon.stub().callsFake(async (_t: string, _c: unknown, _s: unknown, meta?: CleanupMeta) => {
			if (meta) { meta.cleanedBy = 'local'; }
			return 'cleaned locally';
		});
		const controller = new DictationController(deps as unknown as ControllerDeps);

		await dictate(controller);

		assert.ok(deps.delivery.paste.calledOnceWith('cleaned locally'));
		assert.ok(deps.ui.showMessage.calledOnceWithExactly(HUD_MESSAGES.localCleanup));
	});

	test('a cleanup offline fallback names it; with an offline transcription too, both (VERBA-15)', async () => {
		const deps = createDeps();
		deps.cleanup.process = sinon.stub().callsFake(async (_t: string, _c: unknown, _s: unknown, meta?: CleanupMeta) => {
			if (meta) { meta.cleanedBy = 'local'; meta.offlineFallback = true; }
			return 'cleaned locally';
		});
		await dictate(new DictationController(deps as unknown as ControllerDeps));
		assert.ok(deps.ui.showMessage.calledOnceWithExactly(HUD_MESSAGES.cleanupOfflineFallback));

		const both = createDeps();
		both.deepgram.transcribe = sinon.stub().resolves({ text: 'hello', offlineFallback: true });
		both.cleanup.process = deps.cleanup.process;
		await dictate(new DictationController(both as unknown as ControllerDeps));
		assert.ok(both.ui.showMessage.calledOnceWithExactly(HUD_MESSAGES.offlineAllLocal));
	});

	test('a local cleanup that times out names the local model, not Claude, and shows no "cleaned" HUD (VERBA-15)', async () => {
		const deps = createDeps();
		deps.cleanup.process = sinon.stub().callsFake((_t: string, _c: unknown, _s: unknown, meta?: CleanupMeta) => {
			if (meta) { meta.cleanedBy = 'local'; }
			return new Promise(() => {});
		});
		await dictate(new DictationController({ ...(deps as unknown as ControllerDeps), cleanupTimeoutMs: 10 }));
		assert.ok(deps.delivery.paste.calledOnceWith('raw transcript'), 'the raw transcript is delivered');
		assert.ok(deps.notifier.warn.calledWithMatch(/local cleanup timed out/));
		assert.ok(deps.notifier.warn.neverCalledWithMatch(/Claude may be unreachable/));
		assert.ok(deps.ui.showMessage.notCalled);
	});

	test('a rejected local result delivers the raw transcript without the "cleaned locally" HUD (VERBA-15)', async () => {
		const deps = createDeps();
		deps.cleanup.process = sinon.stub().callsFake(async (_t: string, _c: unknown, _s: unknown, meta?: CleanupMeta) => {
			if (meta) { meta.cleanedBy = 'local'; }
			throw new Error('Local cleanup result discarded: the local model answered the dictation instead of cleaning it');
		});
		await dictate(new DictationController(deps as unknown as ControllerDeps));
		assert.ok(deps.delivery.paste.calledOnceWith('raw transcript'));
		assert.ok(deps.notifier.warn.calledWithMatch(/cleanup skipped/));
		assert.ok(deps.ui.showMessage.notCalled);
	});

	test('a Claude cleanup shows no local hint', async () => {
		const deps = createDeps();
		deps.cleanup.process = sinon.stub().callsFake(async (_t: string, _c: unknown, _s: unknown, meta?: CleanupMeta) => {
			if (meta) { meta.cleanedBy = 'claude'; }
			return 'cleaned by claude';
		});
		await dictate(new DictationController(deps as unknown as ControllerDeps));
		assert.ok(deps.ui.showMessage.notCalled);
	});

	test('the active provider sets the transcribe bound and its timeout message (VERBA-17)', async () => {
		const deps = createDeps();
		deps.deepgram.transcribe = sinon.stub().returns(new Promise(() => {}));
		const controller = new DictationController({
			...(deps as unknown as ControllerDeps),
			transcribeTimeoutMs: 60_000,
			deepgram: { ...deps.deepgram, timeoutMs: () => 10, kind: () => 'local' },
		} as unknown as ControllerDeps);

		await dictate(controller);

		assert.ok(deps.notifier.error.calledWithMatch(/local transcription timed out after 10ms/), 'the local bound (10 ms) applies, not the default');
		assert.ok(deps.cleanup.process.notCalled);
	});

	test('a slow offline fallback gets its own bound, not Deepgram\'s (real switch, VERBA-17)', async () => {
		const deps = createDeps();
		const local = {
			isReady: sinon.stub().resolves(true),
			// Longer than the controller's (Deepgram) default bound below.
			transcribe: sinon.stub().callsFake(() => new Promise((r) => setTimeout(() => r({ text: 'offline text' }), 40))),
		};
		const cloud = {
			prepareApiKey: sinon.stub().resolves(),
			transcribe: sinon.stub().rejects(new Error(`Transcription failed: ${OFFLINE_SENTINEL}: dns error`)),
			takeBilledAudioSec: sinon.stub().returns(undefined),
		};
		const sw = new TranscriptionSwitch(() => 'deepgram', cloud, local);
		await sw.refreshLocalReady();
		const controller = new DictationController({
			...(deps as unknown as ControllerDeps),
			transcribeTimeoutMs: 10,
			deepgram: {
				prepareApiKey: (s?: AbortSignal) => sw.prepareApiKey(s),
				transcribe: (p: string, s?: AbortSignal) => sw.transcribe(p, [], s),
				takeBilledAudioSec: () => sw.takeBilledAudioSec(),
				timeoutMs: () => sw.timeoutMs(),
				kind: () => sw.kind(),
			},
		} as unknown as ControllerDeps);

		await dictate(controller);

		assert.ok(deps.notifier.error.notCalled, 'no timeout');
		assert.ok(deps.delivery.paste.calledOnce);
		assert.ok(deps.ui.showMessage.calledOnceWithExactly(HUD_MESSAGES.offlineFallback));
	});

	test('a provider without its own bound keeps the default and the Deepgram message', async () => {
		const deps = createDeps();
		deps.deepgram.transcribe = sinon.stub().returns(new Promise(() => {}));
		const controller = new DictationController({
			...(deps as unknown as ControllerDeps),
			transcribeTimeoutMs: 10,
			deepgram: { ...deps.deepgram, timeoutMs: () => undefined, kind: () => 'deepgram' },
		} as unknown as ControllerDeps);

		await dictate(controller);

		assert.ok(deps.notifier.error.calledWithMatch(/Deepgram may be unreachable/));
	});

	test('a new recording during the message window cancels the pending hide timer (supersession)', async () => {
		let cancelled = false;
		const deps = createDeps();
		deps.delivery.paste = sinon.stub().resolves('secure-input');
		const controller = new DictationController({
			...deps,
			schedule: (fn: () => void) => { void fn; return () => { cancelled = true; }; },
		} as unknown as ControllerDeps);

		await dictate(controller); // shows message, arms hide timer
		await controller.handleHotkey(); // new recording → setState('recording') must cancel the timer

		assert.strictEqual(cancelled, true, 'the pending HUD message hide timer was cancelled');
		assert.ok(deps.ui.setState.calledWith('recording'), 'the new recording took over the pill');
	});
});
