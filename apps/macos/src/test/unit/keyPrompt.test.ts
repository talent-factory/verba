import * as assert from 'assert';

import { KeyPromptCoordinator } from '../../keyPrompt';
import { createFakePromptPorts } from './fakeKeyPromptPorts';

const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

suite('KeyPromptCoordinator', () => {
	test('after the user saves a key, the window is hidden and focus goes back to the app that was frontmost', async () => {
		const fake = createFakePromptPorts({ targetPid: 777 });
		const prompts = new KeyPromptCoordinator(fake.ports);

		const pending = prompts.request('Deepgram API key');
		await tick();
		assert.strictEqual(fake.state.verbaFocused, true, 'the prompt focuses Verba while open');
		fake.answer('dg-123');

		assert.strictEqual(await pending, 'dg-123');
		assert.strictEqual(fake.state.hides, 1);
		assert.deepStrictEqual(fake.state.restored, [777]);
		assert.strictEqual(fake.state.verbaFocused, false, 'Verba must not keep focus after the prompt');
		assert.strictEqual(await prompts.takeFocusLost(), false);
	});

	test('focus is handed back before the caller sees the key (so a later paste cannot race it)', async () => {
		const fake = createFakePromptPorts({ autoAnswer: 'k' });
		const prompts = new KeyPromptCoordinator(fake.ports);

		await prompts.request('Deepgram API key');

		assert.strictEqual(fake.state.verbaFocused, false);
	});

	test('a cancelled prompt also hides the window and restores focus', async () => {
		const fake = createFakePromptPorts();
		const prompts = new KeyPromptCoordinator(fake.ports);

		const pending = prompts.request('Deepgram API key');
		await tick();
		fake.answer(undefined);

		assert.strictEqual(await pending, undefined);
		assert.strictEqual(fake.state.verbaFocused, false);
	});

	test('a failed focus hand-back is reported once via takeFocusLost', async () => {
		const fake = createFakePromptPorts({ restoreSucceeds: false, autoAnswer: 'k' });
		const prompts = new KeyPromptCoordinator(fake.ports);

		await prompts.request('Deepgram API key');

		assert.strictEqual(await prompts.takeFocusLost(), true);
		assert.strictEqual(await prompts.takeFocusLost(), false, 'the flag is consumed');
	});

	test('no frontmost target app (Verba itself was frontmost) counts as focus lost', async () => {
		const fake = createFakePromptPorts({ targetPid: null, autoAnswer: 'k' });
		const prompts = new KeyPromptCoordinator(fake.ports);

		await prompts.request('Deepgram API key');

		assert.deepStrictEqual(fake.state.restored, []);
		assert.strictEqual(await prompts.takeFocusLost(), true);
	});

	test('a second request while a prompt is open reuses it instead of stacking a second form', async () => {
		const fake = createFakePromptPorts();
		const prompts = new KeyPromptCoordinator(fake.ports);

		const first = prompts.request('Deepgram API key');
		const second = prompts.request('Deepgram API key');
		await tick();
		assert.strictEqual(fake.state.openForms, 1);
		fake.answer('dg-1');

		assert.strictEqual(await first, 'dg-1');
		assert.strictEqual(await second, 'dg-1');
		assert.strictEqual(fake.state.maxOpenForms, 1);
	});

	test('a request for a different key replaces the open prompt (never two forms)', async () => {
		const fake = createFakePromptPorts();
		const prompts = new KeyPromptCoordinator(fake.ports);

		const first = prompts.request('Deepgram API key');
		await tick();
		const second = prompts.request('Anthropic API key');
		assert.strictEqual(await first, undefined, 'the replaced prompt resolves as cancelled');
		await tick();
		assert.deepStrictEqual(fake.state.shown, ['Deepgram API key', 'Anthropic API key']);
		fake.answer('sk-ant');

		assert.strictEqual(await second, 'sk-ant');
		assert.strictEqual(fake.state.maxOpenForms, 1);
	});

	test('aborting the request signal removes the form and resolves undefined (no orphan)', async () => {
		const fake = createFakePromptPorts();
		const prompts = new KeyPromptCoordinator(fake.ports);
		const abort = new AbortController();

		const pending = prompts.request('Deepgram API key', abort.signal);
		await tick();
		abort.abort();

		assert.strictEqual(await pending, undefined);
		assert.strictEqual(fake.state.openForms, 0);
		assert.strictEqual(fake.state.verbaFocused, false);
	});

	test('an abort before the form is shown still dismisses it once it appears', async () => {
		const fake = createFakePromptPorts();
		const prompts = new KeyPromptCoordinator(fake.ports);

		const pending = prompts.request('Deepgram API key');
		prompts.cancel(); // synchronously, before showForm resolved

		assert.strictEqual(await pending, undefined);
		assert.strictEqual(fake.state.openForms, 0);
	});

	test('an already-aborted signal never opens a form', async () => {
		const fake = createFakePromptPorts();
		const prompts = new KeyPromptCoordinator(fake.ports);
		const abort = new AbortController();
		abort.abort();

		assert.strictEqual(await prompts.request('Deepgram API key', abort.signal), undefined);
		assert.strictEqual(fake.state.shown.length, 0);
	});

	test('a failing showForm resolves undefined and still hands focus back', async () => {
		const fake = createFakePromptPorts();
		fake.ports.showForm = async () => { throw new Error('no #app'); };
		const prompts = new KeyPromptCoordinator(fake.ports, () => {});

		assert.strictEqual(await prompts.request('Deepgram API key'), undefined);
		assert.strictEqual(fake.state.hides, 1);
	});

	test('takeFocusLost dismisses a still-open prompt and waits for the focus hand-back to finish', async () => {
		const fake = createFakePromptPorts({ targetPid: 99 });
		let releaseRestore!: () => void;
		const restore = fake.ports.restoreFocus;
		fake.ports.restoreFocus = async (pid) => { await new Promise<void>((r) => { releaseRestore = r; }); return restore(pid); };
		const prompts = new KeyPromptCoordinator(fake.ports);

		const pending = prompts.request('Anthropic API key');
		await tick();
		let lost: boolean | undefined;
		const check = prompts.takeFocusLost().then((v) => { lost = v; });
		await tick();
		assert.strictEqual(fake.state.openForms, 0, 'the open form is dismissed');
		assert.strictEqual(lost, undefined, 'must not answer before focus is back');
		releaseRestore();
		await check;
		await pending;

		assert.strictEqual(lost, false);
		assert.strictEqual(fake.state.verbaFocused, false);
	});

	test('a hand-back that stalls (IPC never settles) is bounded and reported as focus lost', async () => {
		const fake = createFakePromptPorts({ autoAnswer: 'k' });
		fake.ports.restoreFocus = () => new Promise<boolean>(() => {});
		const prompts = new KeyPromptCoordinator(fake.ports, () => {}, 10);

		assert.strictEqual(await prompts.request('Deepgram API key'), 'k');
		assert.strictEqual(await prompts.takeFocusLost(), true);
	});

	// Code review on PR #62: unbounded IPC before the form exists hung the flow.
	test('a showForm that never settles cannot hang takeFocusLost (stall case)', async () => {
		const fake = createFakePromptPorts();
		fake.ports.showForm = () => new Promise(() => {});
		const prompts = new KeyPromptCoordinator(fake.ports, () => {}, 10);

		const pending = prompts.request('Deepgram API key');
		await tick();
		prompts.cancel(); // no handle yet: dismiss() alone could not reach it

		assert.strictEqual(await prompts.takeFocusLost(), true, 'a stuck form counts as focus lost');
		assert.strictEqual(await pending, undefined);
	});

	test('a form that appears only after the showForm bound is dismissed right away', async () => {
		const fake = createFakePromptPorts();
		const realShow = fake.ports.showForm;
		fake.ports.showForm = async (label) => { await new Promise((r) => setTimeout(r, 30)); return realShow(label); };
		const prompts = new KeyPromptCoordinator(fake.ports, () => {}, 10);

		assert.strictEqual(await prompts.request('Deepgram API key'), undefined);
		await new Promise((r) => setTimeout(r, 40));

		assert.strictEqual(fake.state.openForms, 0, 'the late form must not stay open');
	});

	test('a frontmostPid that never settles is bounded; the prompt still works', async () => {
		const fake = createFakePromptPorts({ autoAnswer: 'k' });
		fake.ports.frontmostPid = () => new Promise(() => {});
		const prompts = new KeyPromptCoordinator(fake.ports, () => {}, 10);

		assert.strictEqual(await prompts.request('Deepgram API key'), 'k');
		assert.strictEqual(await prompts.takeFocusLost(), true, 'no target pid known → no blind paste');
	});

	// VERBA-41, finding 1: in the real trigger (macOS Keychain access dialog,
	// denied) Verba or SecurityAgent is frontmost by the time the prompt opens.
	// The app captured at the start of the dictation must be the hand-back target.
	test('focus goes back to the app captured at flow start, even if Verba is frontmost when the prompt opens', async () => {
		const fake = createFakePromptPorts({ targetPid: 501, autoAnswer: 'k' });
		const prompts = new KeyPromptCoordinator(fake.ports);

		await prompts.captureFlowTarget();
		fake.state.verbaFocused = true; // e.g. after the Keychain dialog was denied

		assert.strictEqual(await prompts.request('Deepgram API key'), 'k');
		assert.deepStrictEqual(fake.state.restored, [501]);
		assert.strictEqual(await prompts.takeFocusLost(), false);
	});

	test('focus goes back to the app captured at flow start, even if another app (SecurityAgent) is frontmost when the prompt opens', async () => {
		const fake = createFakePromptPorts({ targetPid: 501, autoAnswer: 'k' });
		const prompts = new KeyPromptCoordinator(fake.ports);

		await prompts.captureFlowTarget();
		fake.state.frontmostPid = 999;

		await prompts.request('Deepgram API key');
		assert.deepStrictEqual(fake.state.restored, [501]);
	});

	test('without a flow target (Verba was frontmost at flow start) the prompt falls back to reading the frontmost app', async () => {
		const fake = createFakePromptPorts({ targetPid: 501, autoAnswer: 'k' });
		const prompts = new KeyPromptCoordinator(fake.ports);
		fake.state.verbaFocused = true;
		await prompts.captureFlowTarget(); // null: nothing to hand back to
		fake.state.verbaFocused = false;

		await prompts.request('Deepgram API key');
		assert.deepStrictEqual(fake.state.restored, [501]);
	});

	test('takeFocusLost ends the flow: a later prompt does not reuse the old flow target', async () => {
		const fake = createFakePromptPorts({ targetPid: 501, autoAnswer: 'k' });
		const prompts = new KeyPromptCoordinator(fake.ports);
		await prompts.captureFlowTarget();
		await prompts.takeFocusLost();
		fake.state.frontmostPid = 777;

		await prompts.request('Deepgram API key');
		assert.deepStrictEqual(fake.state.restored, [777]);
	});

	test('a flow-target capture that never settles is bounded; focus then counts as lost (no fallback read at the wrong moment)', async () => {
		const fake = createFakePromptPorts({ targetPid: 501, autoAnswer: 'k' });
		const realFrontmost = fake.ports.frontmostPid;
		fake.ports.frontmostPid = () => new Promise(() => {});
		const prompts = new KeyPromptCoordinator(fake.ports, () => {}, 10);

		await prompts.captureFlowTarget();
		fake.ports.frontmostPid = realFrontmost;
		fake.state.frontmostPid = 999; // SecurityAgent after a denied Keychain dialog

		assert.strictEqual(await prompts.request('Deepgram API key'), 'k');
		assert.deepStrictEqual(fake.state.restored, [], 'focus is not handed to whatever is frontmost now');
		assert.strictEqual(fake.state.verbaFocused, true, 'the window was hidden, but nothing was re-activated');
		assert.strictEqual(await prompts.takeFocusLost(), true, 'no blind paste');
	});

	test('a flow-target capture that rejects resolves, is logged, and makes focus count as lost', async () => {
		const fake = createFakePromptPorts({ targetPid: 501, autoAnswer: 'k' });
		const realFrontmost = fake.ports.frontmostPid;
		fake.ports.frontmostPid = () => Promise.reject(new Error('ipc down'));
		const logs: string[] = [];
		const prompts = new KeyPromptCoordinator(fake.ports, (m) => logs.push(m));

		await prompts.captureFlowTarget(); // must not reject
		fake.ports.frontmostPid = realFrontmost;

		await prompts.request('Deepgram API key');
		assert.ok(logs.some((m) => /ipc down/.test(m)), logs.join('\n'));
		assert.deepStrictEqual(fake.state.restored, []);
		assert.strictEqual(await prompts.takeFocusLost(), true);
	});

	test('the flow target serves both prompts of one dictation (Deepgram, then Anthropic)', async () => {
		const fake = createFakePromptPorts({ targetPid: 501, autoAnswer: 'k' });
		const prompts = new KeyPromptCoordinator(fake.ports);
		await prompts.captureFlowTarget();

		fake.state.frontmostPid = 999; // first denied Keychain dialog
		await prompts.request('Deepgram API key');
		fake.state.frontmostPid = 999; // second denied Keychain dialog
		await prompts.request('Anthropic API key');

		assert.deepStrictEqual(fake.state.restored, [501, 501]);
		assert.strictEqual(await prompts.takeFocusLost(), false);
	});

	test('if the captured app cannot be re-activated (e.g. it quit), focus counts as lost; no fallback to another app', async () => {
		const fake = createFakePromptPorts({ targetPid: 501, autoAnswer: 'k', restoreSucceeds: false });
		const prompts = new KeyPromptCoordinator(fake.ports);
		await prompts.captureFlowTarget();
		fake.state.frontmostPid = 999;

		await prompts.request('Deepgram API key');

		assert.deepStrictEqual(fake.state.restored, [501], 'only the captured app is tried');
		assert.strictEqual(await prompts.takeFocusLost(), true);
	});

	// Code review on PR #62: on macOS 14+ activation is cooperative; Verba must
	// still be the active app when it hands activation to the target.
	test('the target app is re-activated before the Verba window is hidden', async () => {
		const fake = createFakePromptPorts({ autoAnswer: 'k' });
		const prompts = new KeyPromptCoordinator(fake.ports);

		await prompts.request('Deepgram API key');

		assert.deepStrictEqual(fake.state.calls, ['restoreFocus', 'hideWindow']);
	});
});
