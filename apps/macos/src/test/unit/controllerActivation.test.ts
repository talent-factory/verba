import * as assert from 'assert';
import * as sinon from 'sinon';

import type { ActivationMode } from '@verba/core';

import { DictationController, type ControllerDeps, type PttRelease } from '../../controller';
import type { Intent } from '../../delivery';
import { HUD_MESSAGES } from '../../visualization/messagePresentation';
import { createDeps } from './controller.test';
import { useUiLanguage } from './uiLanguageHook';

/** A macrotask flush, so queued async work settles. */
const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

const clean = (intent: Intent = 'insert'): PttRelease => ({ intent, chorded: false, secureInput: false });
const chord = (intent: Intent = 'insert'): PttRelease => ({ intent, chorded: true, secureInput: false });
const secure = (intent: Intent = 'insert'): PttRelease => ({ intent, chorded: false, secureInput: true });

/**
 * A controller in the given activation mode (changeable via `setMode`), with a
 * manual arm scheduler: `fireArm()` lets the push-to-talk hold threshold
 * elapse. The HUD-message hide timer also goes through `schedule`; it is never
 * fired here.
 */
function setup(initialMode: ActivationMode, overrides: Partial<ControllerDeps> = {}) {
	const deps = createDeps();
	let mode = initialMode;
	let armFn: (() => void) | null = null;
	const controller = new DictationController({
		...deps,
		activationMode: () => mode,
		schedule: (fn: () => void, ms: number) => {
			// Only the arm timer uses the hold threshold (200ms); the HUD message
			// hide timer uses 5000ms.
			if (ms === 200) { armFn = fn; return () => { armFn = null; }; }
			return () => {};
		},
		holdThresholdMs: 200,
		...overrides,
	} as unknown as ControllerDeps);
	const invokeStub = (overrides.invoke ?? deps.invoke) as unknown as sinon.SinonStub;
	return {
		deps,
		controller,
		setMode: (m: ActivationMode) => { mode = m; },
		armed: () => armFn !== null,
		fireArm: async () => { const fn = armFn; armFn = null; fn?.(); await tick(); },
		calls: (cmd: string) => invokeStub.getCalls().filter((c) => c.args[0] === cmd).length,
		/** The intent the last paste was delivered with (generic surface: paste; submit → pressEnter is agent-only). */
		lastLatched: () => (deps.ui.setState as sinon.SinonStub).getCalls().filter((c) => c.args[0] === 'recording').at(-1)?.args[1],
	};
}

suite('DictationController activation modes (VERBA-11)', () => {
	useUiLanguage('en');

	suite('toggle', () => {
		test('a clean press starts a latched recording, the next clean press stops it', async () => {
			const t = setup('toggle');
			await t.controller.handlePttDown('insert');
			assert.strictEqual(t.armed(), false, 'toggle mode never arms a hold timer');
			assert.strictEqual(t.calls('start_capture'), 0, 'nothing starts on the press itself');
			await t.controller.handlePttUp(clean('insert'));
			assert.strictEqual(t.calls('start_capture'), 1);
			assert.strictEqual(t.lastLatched(), true, 'HUD shows the latched recording');

			await t.controller.handlePttDown('insert');
			await t.controller.handlePttUp(clean('insert'));
			await tick();
			assert.strictEqual(t.calls('stop_capture'), 1);
			assert.strictEqual(t.deps.delivery.paste.callCount, 1);
		});

		test('the stop key decides the intent: right-Option stops with submit', async () => {
			const delivered: Intent[] = [];
			const t = setup('toggle');
			t.deps.delivery.detectSurface = sinon.stub().resolves({ class: 'agent', agent: 'claude', paneId: 'p' });
			t.deps.delivery.herdrSend = sinon.stub().callsFake(async (_p: string, _t: string, submit: boolean) => {
				delivered.push(submit ? 'submit' : 'insert');
				return 'delivered';
			});
			await t.controller.handlePttUp(clean('insert')); // start with right-⌘
			await t.controller.handlePttUp(clean('submit')); // stop with right-⌥
			await tick();
			assert.deepStrictEqual(delivered, ['submit']);
		});

		test('a chord neither starts nor stops (right-⌘+C, right-⌘+Tab)', async () => {
			const t = setup('toggle');
			await t.controller.handlePttUp(chord());
			assert.strictEqual(t.calls('start_capture'), 0, 'chord while idle does not start');
			await t.controller.handlePttUp(clean());
			await t.controller.handlePttUp(chord());
			assert.strictEqual(t.calls('stop_capture'), 0, 'chord while latched does not stop');
		});

		test('a release without tap data counts as a chord', async () => {
			const t = setup('toggle');
			await t.controller.handlePttUp();
			assert.strictEqual(t.calls('start_capture'), 0);
		});

		test('Secure Input: a release neither starts nor stops a latched recording (right-⌘+V looks clean)', async () => {
			const t = setup('toggle');
			await t.controller.handlePttUp(secure());
			assert.strictEqual(t.calls('start_capture'), 0, 'no start: a chord may have gone unseen');
			await t.controller.handlePttUp(clean());
			await t.controller.handlePttUp(secure());
			await tick();
			assert.strictEqual(t.calls('stop_capture'), 0, 'no stop: right-⌘+V under Secure Input must not end it');
			assert.strictEqual(t.lastLatched(), true, 'still recording');
			await t.controller.handlePttUp(clean()); // a tap outside Secure Input stops
			await tick();
			assert.strictEqual(t.calls('stop_capture'), 1);
		});

		test('Secure Input: the hotkey and Esc still end a latched recording', async () => {
			const t = setup('toggle');
			await t.controller.handlePttUp(clean());
			await t.controller.handlePttUp(secure());
			await t.controller.handleHotkey();
			await tick();
			assert.strictEqual(t.calls('stop_capture'), 1, 'Ctrl+Alt+D stops');
			const u = setup('toggle');
			await u.controller.handlePttUp(clean());
			await u.controller.handleCancel();
			await tick();
			assert.strictEqual(u.calls('discard_capture'), 1, 'Esc discards');
		});

		test('Secure Input: a release during the start round-trip does not queue a stop', async () => {
			let release: () => void = () => {};
			const deps = createDeps();
			const invoke = deps.invoke as unknown as sinon.SinonStub;
			invoke.withArgs('start_capture').callsFake(() => new Promise<void>((r) => { release = r; }));
			const t = setup('toggle', { invoke: invoke as unknown as ControllerDeps['invoke'] });
			const starting = t.controller.handleHotkey();
			await t.controller.handlePttUp(secure());
			release();
			await starting;
			await tick();
			assert.strictEqual(invoke.withArgs('stop_capture').callCount, 0);
		});

		test('Secure Input: a held push-to-talk recording still ends on release', async () => {
			const t = setup('push-to-talk');
			await t.controller.handlePttDown('insert');
			await t.fireArm();
			await t.controller.handlePttUp(secure());
			await tick();
			assert.strictEqual(t.calls('stop_capture'), 1);
		});
	});

	suite('both', () => {
		test('a hold past the threshold is push-to-talk: release stops with the held intent', async () => {
			const t = setup('both');
			await t.controller.handlePttDown('insert');
			await t.fireArm();
			assert.strictEqual(t.calls('start_capture'), 1);
			assert.strictEqual(t.lastLatched(), false, 'HUD shows a held recording');
			await t.controller.handlePttUp(chord('insert')); // even a chorded release ends a hold
			await tick();
			assert.strictEqual(t.calls('stop_capture'), 1);
		});

		test('a short clean tap latches; a press while latched arms nothing; the next tap stops', async () => {
			const t = setup('both');
			await t.controller.handlePttDown('insert');
			await t.controller.handlePttUp(clean('insert')); // before the threshold
			assert.strictEqual(t.calls('start_capture'), 1);
			assert.strictEqual(t.lastLatched(), true);

			await t.controller.handlePttDown('submit');
			assert.strictEqual(t.armed(), false, 'no hold timer while latched');
			await t.controller.handlePttUp(clean('submit'));
			await tick();
			assert.strictEqual(t.calls('stop_capture'), 1);
		});

		test('a short chorded tap does nothing', async () => {
			const t = setup('both');
			await t.controller.handlePttDown('insert');
			await t.controller.handlePttUp(chord('insert'));
			assert.strictEqual(t.calls('start_capture'), 0);
		});
	});

	suite('push-to-talk', () => {
		test('right-⌘ + C held past the threshold never starts an empty recording', async () => {
			const t = setup('push-to-talk');
			await t.controller.handlePttDown('insert');
			t.controller.handlePttChord(); // C pressed
			await t.fireArm();
			await t.controller.handlePttUp(chord('insert'));
			assert.strictEqual(t.calls('start_capture'), 0);
		});

		test('a chord after the recording started leaves a held recording running until release', async () => {
			const t = setup('push-to-talk');
			await t.controller.handlePttDown('insert');
			await t.fireArm();
			t.controller.handlePttChord();
			assert.strictEqual(t.calls('stop_capture'), 0);
			await t.controller.handlePttUp(chord('insert'));
			await tick();
			assert.strictEqual(t.calls('stop_capture'), 1);
		});

		test('a short clean tap never records', async () => {
			const t = setup('push-to-talk');
			await t.controller.handlePttDown('insert');
			await t.controller.handlePttUp(clean());
			await t.controller.handlePttUp(clean()); // also not as a toggle while idle
			assert.strictEqual(t.calls('start_capture'), 0);
		});

		test('the mode is read live: switching to toggle makes the next tap record', async () => {
			const t = setup('push-to-talk');
			await t.controller.handlePttUp(clean());
			assert.strictEqual(t.calls('start_capture'), 0);
			t.setMode('toggle');
			await t.controller.handlePttUp(clean());
			assert.strictEqual(t.calls('start_capture'), 1);
		});
	});

	suite('Control+Alt+D hotkey', () => {
		for (const mode of ['push-to-talk', 'toggle', 'both'] as const) {
			test(`${mode}: Ctrl + right-⌥ + D starts once; the chorded ⌥ release does not stop it`, async () => {
				const t = setup(mode);
				await t.controller.handlePttDown('submit'); // right-⌥ as part of the chord
				await t.controller.handleHotkey(); // D → hotkey fires, disarms the hold
				assert.strictEqual(t.armed(), false);
				await t.controller.handlePttUp(chord('submit')); // ⌥ released after Ctrl/D
				assert.strictEqual(t.calls('start_capture'), 1);
				assert.strictEqual(t.calls('stop_capture'), 0, 'still recording');
				await t.controller.handleHotkey(); // second Ctrl+Alt+D stops, as insert
				await tick();
				assert.strictEqual(t.calls('stop_capture'), 1);
			});
		}

		for (const mode of ['push-to-talk', 'both'] as const) {
			test(`${mode}: Ctrl held, then right-⌥ held past the threshold, then D starts once and does not stop`, async () => {
				const t = setup(mode);
				await t.controller.handlePttDown('submit', true); // Ctrl already down → chorded press
				assert.strictEqual(t.armed(), false, 'a chorded press never arms');
				await t.fireArm(); // nothing to fire — the threshold passes
				await t.controller.handleHotkey(); // D
				await t.controller.handlePttUp(chord('submit'));
				assert.strictEqual(t.calls('start_capture'), 1);
				assert.strictEqual(t.calls('stop_capture'), 0, 'still recording, no empty dictation');
			});

			test(`${mode}: right-⌥ first, Ctrl after (chord reported), held past the threshold, then D starts once`, async () => {
				const t = setup(mode);
				await t.controller.handlePttDown('submit', false);
				assert.strictEqual(t.armed(), true);
				t.controller.handlePttChord(); // Ctrl pressed while ⌥ is held
				assert.strictEqual(t.armed(), false, 'the chord drops the pending hold');
				await t.fireArm();
				await t.controller.handleHotkey();
				await t.controller.handlePttUp(chord('submit'));
				assert.strictEqual(t.calls('start_capture'), 1);
				assert.strictEqual(t.calls('stop_capture'), 0);
			});
		}

		test('a hotkey recording is latched: a clean right-⌥ tap stops it with submit', async () => {
			const delivered: Intent[] = [];
			const t = setup('push-to-talk');
			t.deps.delivery.detectSurface = sinon.stub().resolves({ class: 'agent', agent: 'claude', paneId: 'p' });
			t.deps.delivery.herdrSend = sinon.stub().callsFake(async (_p: string, _t: string, submit: boolean) => {
				delivered.push(submit ? 'submit' : 'insert');
				return 'delivered';
			});
			await t.controller.handleHotkey();
			assert.strictEqual(t.lastLatched(), true);
			await t.controller.handlePttDown('submit'); // ignored: not idle
			await t.controller.handlePttUp(clean('submit'));
			await tick();
			assert.deepStrictEqual(delivered, ['submit']);
		});
	});

	suite('Esc', () => {
		test('discards a latched recording: no transcription, no delivery, HUD says so', async () => {
			const t = setup('toggle');
			await t.controller.handlePttUp(clean());
			await t.controller.handleCancel();
			await tick();
			assert.strictEqual(t.calls('stop_capture'), 1);
			assert.strictEqual(t.calls('discard_capture'), 1, 'the recording file is deleted');
			assert.strictEqual(t.deps.deepgram.transcribe.callCount, 0);
			assert.strictEqual(t.deps.delivery.paste.callCount, 0);
			assert.ok((t.deps.ui.showMessage as sinon.SinonStub).calledWith(HUD_MESSAGES.cancelled));
			// Back to idle: the next tap records again.
			await t.controller.handlePttUp(clean());
			assert.strictEqual(t.calls('start_capture'), 2);
		});

		test('discards a held recording; the following key release does nothing', async () => {
			const t = setup('push-to-talk');
			await t.controller.handlePttDown('insert');
			await t.fireArm();
			await t.controller.handleCancel();
			await tick();
			await t.controller.handlePttUp(chord('insert')); // the tap saw Esc while held
			await tick();
			assert.strictEqual(t.calls('stop_capture'), 1, 'only the cancel stopped the capture');
			assert.strictEqual(t.deps.deepgram.transcribe.callCount, 0);
		});

		test('disarms a pending hold, so it never records', async () => {
			const t = setup('push-to-talk');
			await t.controller.handlePttDown('insert');
			await t.controller.handleCancel();
			assert.strictEqual(t.armed(), false);
			await t.controller.handlePttUp(chord('insert'));
			assert.strictEqual(t.calls('start_capture'), 0);
		});

		test('during a start in flight: the recording is discarded once it has started', async () => {
			let releaseStart: () => void = () => {};
			const deps = createDeps();
			const invoke = deps.invoke as unknown as sinon.SinonStub;
			invoke.withArgs('start_capture').returns(new Promise<void>((r) => { releaseStart = r; }));
			const t = setup('toggle', { invoke: invoke as unknown as ControllerDeps['invoke'] });
			const starting = t.controller.handlePttUp(clean());
			await t.controller.handleCancel();
			releaseStart();
			await starting;
			await tick();
			assert.strictEqual(invoke.withArgs('stop_capture').callCount, 1);
			assert.strictEqual(invoke.withArgs('discard_capture').callCount, 1);
			assert.strictEqual(t.deps.deepgram.transcribe.callCount, 0);
		});

		test('has no effect while idle or after the recording stopped', async () => {
			const t = setup('toggle');
			await t.controller.handleCancel();
			assert.strictEqual(t.calls('stop_capture'), 0);

			let releaseTranscribe: (v: { text: string }) => void = () => {};
			t.deps.deepgram.transcribe = sinon.stub().returns(new Promise((r) => { releaseTranscribe = r; }));
			await t.controller.handlePttUp(clean());
			const stopping = t.controller.handlePttUp(clean());
			await tick(); // now transcribing
			await t.controller.handleCancel();
			releaseTranscribe({ text: 'raw transcript' });
			await stopping;
			assert.strictEqual(t.calls('stop_capture'), 1);
			assert.strictEqual(t.calls('discard_capture'), 1, 'only the normal post-delivery cleanup');
			assert.strictEqual(t.deps.delivery.paste.callCount, 1, 'the dictation is still delivered');
		});

		test('stall: a stop_capture that never settles still ends, and no recording starts meanwhile', async () => {
			const deps = createDeps();
			const invoke = deps.invoke as unknown as sinon.SinonStub;
			invoke.withArgs('stop_capture').returns(new Promise(() => {}));
			const t = setup('toggle', { invoke: invoke as unknown as ControllerDeps['invoke'], stopCaptureTimeoutMs: 20 });
			await t.controller.handlePttUp(clean());
			const cancelling = t.controller.handleCancel();
			await t.controller.handlePttUp(clean()); // a tap during the stuck stop
			await t.controller.handleHotkey(); // and the hotkey
			assert.strictEqual(invoke.withArgs('start_capture').callCount, 1, 'no second capture while stopping');
			await cancelling;
			assert.ok(t.deps.notifier.error.calledWithMatch(/could not be stopped/));
			assert.ok(t.deps.setDictationActive.calledWith(false), 'heartbeat stopped again');
			await t.controller.handlePttUp(clean());
			assert.strictEqual(invoke.withArgs('start_capture').callCount, 2, 'usable again afterwards');
		});
	});
});

suite('DictationController activation edge cases (VERBA-11 review)', () => {
	useUiLanguage('en');

	const timed = (heldMs: number, intent: Intent = 'insert'): PttRelease => ({ intent, chorded: false, secureInput: false, heldMs });

	/** `start_capture` stays pending until `release()`. */
	function slowStart(mode: ActivationMode) {
		let release: () => void = () => {};
		const deps = createDeps();
		const invoke = deps.invoke as unknown as sinon.SinonStub;
		invoke.withArgs('start_capture').callsFake(() => new Promise<void>((r) => { release = r; }));
		const t = setup(mode, { invoke: invoke as unknown as ControllerDeps['invoke'] });
		return { t, invoke, release: () => release() };
	}

	suite('hotkey start in flight', () => {
		test('Esc during the start round-trip discards the hotkey recording', async () => {
			const { t, invoke, release } = slowStart('toggle');
			const starting = t.controller.handleHotkey();
			await t.controller.handleCancel();
			release();
			await starting;
			await tick();
			assert.strictEqual(invoke.withArgs('discard_capture').callCount, 1);
			assert.strictEqual(t.deps.deepgram.transcribe.callCount, 0);
		});

		test('a toggle tap during the start round-trip stops it instead of starting a second capture', async () => {
			const { t, invoke, release } = slowStart('toggle');
			const starting = t.controller.handleHotkey();
			await t.controller.handlePttUp(clean());
			release();
			await starting;
			await tick();
			assert.strictEqual(invoke.withArgs('start_capture').callCount, 1);
			assert.strictEqual(invoke.withArgs('stop_capture').callCount, 1);
		});

		test('a second hotkey press during the start round-trip stops the recording once started', async () => {
			const { t, invoke, release } = slowStart('push-to-talk');
			const starting = t.controller.handleHotkey();
			await t.controller.handleHotkey();
			release();
			await starting;
			await tick();
			assert.strictEqual(invoke.withArgs('start_capture').callCount, 1);
			assert.strictEqual(invoke.withArgs('stop_capture').callCount, 1);
		});
	});

	suite('both: hold vs. tap by measured duration', () => {
		test('a long press whose (throttled) timer never fired starts nothing', async () => {
			const t = setup('both');
			await t.controller.handlePttDown('insert');
			await t.controller.handlePttUp(timed(600));
			assert.strictEqual(t.calls('start_capture'), 0, 'a hold must never become a latched recording');
		});

		test('a short clean press still latches', async () => {
			const t = setup('both');
			await t.controller.handlePttDown('insert');
			await t.controller.handlePttUp(timed(120));
			assert.strictEqual(t.calls('start_capture'), 1);
			assert.strictEqual(t.lastLatched(), true);
		});

		test('a short press whose timer fired late keeps recording, latched', async () => {
			const t = setup('both');
			await t.controller.handlePttDown('insert');
			await t.fireArm();
			await t.controller.handlePttUp(timed(150));
			await tick();
			assert.strictEqual(t.calls('stop_capture'), 0, 'a tap does not stop');
			assert.strictEqual(t.lastLatched(), true, 'HUD switches to latched');
			await t.controller.handlePttUp(clean());
			await tick();
			assert.strictEqual(t.calls('stop_capture'), 1, 'the next tap stops');
		});

		test('a short press released while the hold start is in flight latches', async () => {
			const { t, invoke, release } = slowStart('both');
			await t.controller.handlePttDown('insert');
			const fired = t.fireArm();
			await t.controller.handlePttUp(timed(150));
			release();
			await fired;
			await tick();
			assert.strictEqual(invoke.withArgs('stop_capture').callCount, 0);
			assert.strictEqual(t.lastLatched(), true);
		});

		test('a real hold still stops on release', async () => {
			const t = setup('both');
			await t.controller.handlePttDown('insert');
			await t.fireArm();
			await t.controller.handlePttUp(timed(800));
			await tick();
			assert.strictEqual(t.calls('stop_capture'), 1);
		});

		test('push-to-talk mode ignores the duration: release always stops a hold', async () => {
			const t = setup('push-to-talk');
			await t.controller.handlePttDown('insert');
			await t.fireArm();
			await t.controller.handlePttUp(timed(150));
			await tick();
			assert.strictEqual(t.calls('stop_capture'), 1);
		});
	});
});

suite('DictationController activation edge cases (VERBA-11 review 2)', () => {
	useUiLanguage('en');

	test('Esc: a WAV that arrives after the stop timeout is still deleted', async () => {
		let lateStop: (path: string) => void = () => {};
		const deps = createDeps();
		const invoke = deps.invoke as unknown as sinon.SinonStub;
		invoke.withArgs('stop_capture').returns(new Promise<string>((r) => { lateStop = r; }));
		const t = setup('toggle', { invoke: invoke as unknown as ControllerDeps['invoke'], stopCaptureTimeoutMs: 20 });
		await t.controller.handlePttUp(clean());
		await t.controller.handleCancel(); // times out
		assert.strictEqual(invoke.withArgs('discard_capture').callCount, 0);
		lateStop('/tmp/late.wav');
		await tick();
		assert.ok(invoke.calledWith('discard_capture', { path: '/tmp/late.wav' }), 'the discarded audio must not stay on disk');
	});

	test('toggle: a press that began while busy does not start a recording when released after the flow', async () => {
		let releaseTranscribe: (v: { text: string }) => void = () => {};
		const t = setup('toggle');
		t.deps.deepgram.transcribe = sinon.stub().returns(new Promise((r) => { releaseTranscribe = r; }));
		await t.controller.handlePttUp(clean()); // start
		const flow = t.controller.handlePttUp(clean()); // stop → transcribing
		await tick();
		await t.controller.handlePttDown('insert'); // pressed while busy
		releaseTranscribe({ text: 'hallo' });
		await flow;
		await tick();
		await t.controller.handlePttUp(clean()); // released after the flow ended
		assert.strictEqual(t.calls('start_capture'), 1, 'no unexpected recording after the paste');
		// The next normal tap works again.
		await t.controller.handlePttDown('insert');
		await t.controller.handlePttUp(clean());
		assert.strictEqual(t.calls('start_capture'), 2);
	});

	test('toggle: a press that began during an Esc cancel does not start a recording', async () => {
		let lateStop: (path: string) => void = () => {};
		const deps = createDeps();
		const invoke = deps.invoke as unknown as sinon.SinonStub;
		invoke.withArgs('stop_capture').returns(new Promise<string>((r) => { lateStop = r; }));
		const t = setup('toggle', { invoke: invoke as unknown as ControllerDeps['invoke'] });
		await t.controller.handlePttUp(clean());
		const cancelling = t.controller.handleCancel();
		await t.controller.handlePttDown('insert'); // pressed during the cancel
		lateStop('/tmp/x.wav');
		await cancelling;
		await t.controller.handlePttUp(clean());
		assert.strictEqual(invoke.withArgs('start_capture').callCount, 1);
	});
});
