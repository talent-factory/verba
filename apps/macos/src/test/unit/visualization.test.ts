import * as assert from 'assert';
import * as sinon from 'sinon';

import { createVisualization } from '../../visualization/visualization';
import { presentationFor } from '../../visualization/statePresentation';
import { HUD_MESSAGES } from '../../visualization/messagePresentation';

suite('createVisualization', () => {
	test('setState invokes both tray and hud commands with mapped values', () => {
		const invoke = sinon.stub().resolves(undefined);
		createVisualization(invoke).setState('recording');

		const tray = invoke.getCalls().find((c) => c.args[0] === 'set_tray_state');
		const hud = invoke.getCalls().find((c) => c.args[0] === 'set_hud_state');
		assert.ok(tray, 'set_tray_state called');
		assert.ok(hud, 'set_hud_state called');
		assert.deepStrictEqual(tray!.args[1], { state: 'recording', tooltip: 'Verba — Aufnahme', title: '●' });
		assert.deepStrictEqual(hud!.args[1], { state: 'recording', label: 'Aufnahme …', icon: '🎙', accent: '#e5484d' });
	});

	test('showCleanupProgress updates only the HUD label of the processing pill (VERBA-66)', () => {
		const invoke = sinon.stub().resolves(undefined);
		createVisualization(invoke).showCleanupProgress(7);

		assert.strictEqual(invoke.getCalls().some((c) => c.args[0] === 'set_tray_state'), false, 'tray untouched');
		const hud = invoke.getCalls().find((c) => c.args[0] === 'set_hud_state');
		assert.strictEqual(hud?.args[1].state, 'processing');
		assert.match(hud?.args[1].label, /7/);
	});

	test('showContinuousPreview shows the text in the recording pill, tray untouched (VERBA-71)', () => {
		const invoke = sinon.stub().resolves(undefined);
		createVisualization(invoke).showContinuousPreview('…bis morgen früh');

		assert.strictEqual(invoke.getCalls().some((c) => c.args[0] === 'set_tray_state'), false, 'tray untouched');
		const hud = invoke.getCalls().find((c) => c.args[0] === 'set_hud_state');
		assert.deepStrictEqual(hud?.args[1], { state: 'recording', label: '…bis morgen früh', icon: '🎙', accent: '#e5484d' });
	});

	test('setState for idle still calls set_hud_state (so the HUD hides)', () => {
		const invoke = sinon.stub().resolves(undefined);
		createVisualization(invoke).setState('idle');
		assert.ok(invoke.getCalls().some((c) => c.args[0] === 'set_hud_state' && c.args[1].state === 'idle'));
	});

	test('is best-effort: a rejecting invoke is caught and logged, not left unhandled', async () => {
		// `setState` is synchronous and fires `void invoke(...).catch(...)`, so it
		// never throws even without the `.catch`. The real guarantee is that the
		// rejection is HANDLED — assert the catch ran (logged) after the microtask
		// queue drains, which also means no unhandled rejection escaped.
		const invoke = sinon.stub().rejects(new Error('ipc down'));
		const warn = sinon.stub(console, 'warn');
		try {
			assert.doesNotThrow(() => createVisualization(invoke).setState('processing'));
			await new Promise((resolve) => setTimeout(resolve, 0));
			assert.ok(warn.called, 'the rejected invoke was caught and logged');
		} finally {
			warn.restore();
		}
	});

	test('showMessage sets the tray to idle and pushes the HUD message with mapped accent', () => {
		const invoke = sinon.stub().resolves(undefined);
		createVisualization(invoke).showMessage(HUD_MESSAGES.secureInput);

		const tray = invoke.getCalls().find((c) => c.args[0] === 'set_tray_state');
		const msg = invoke.getCalls().find((c) => c.args[0] === 'set_hud_message');
		assert.ok(tray, 'set_tray_state called');
		assert.strictEqual(tray!.args[1].state, 'idle');
		assert.ok(msg, 'set_hud_message called');
		assert.deepStrictEqual(msg!.args[1], { label: '⌘V zum Einfügen', icon: '⚠', accent: '#f5a623' });
	});

	test('showMessage maps an error-severity message to the red accent', () => {
		const invoke = sinon.stub().resolves(undefined);
		createVisualization(invoke).showMessage(HUD_MESSAGES.noSpeech);
		const msg = invoke.getCalls().find((c) => c.args[0] === 'set_hud_message');
		assert.deepStrictEqual(msg!.args[1], { label: 'Keine Sprache erkannt', icon: '🔇', accent: '#e5484d' });
	});

	test('continuous dictation (VERBA-65): tray and HUD say so; a HUD message keeps the tray', () => {
		const invoke = sinon.stub().resolves(undefined);
		const v = createVisualization(invoke);
		v.showContinuous();
		const tray = () => invoke.getCalls().filter((c) => c.args[0] === 'set_tray_state').pop()!.args[1];
		assert.strictEqual(tray().state, 'recording');
		assert.match(tray().tooltip, /Durchgehendes Diktat/);
		const hud = invoke.getCalls().find((c) => c.args[0] === 'set_hud_state')!.args[1];
		assert.strictEqual(hud.label, 'Durchgehend · ⌃⌥⇧D beendet');
		const trayCalls = invoke.getCalls().filter((c) => c.args[0] === 'set_tray_state').length;
		v.showHudMessage(HUD_MESSAGES.continuousHeld);
		assert.ok(invoke.getCalls().some((c) => c.args[0] === 'set_hud_message'));
		assert.strictEqual(invoke.getCalls().filter((c) => c.args[0] === 'set_tray_state').length, trayCalls, 'tray untouched');
		v.refreshTray();
		assert.match(tray().tooltip, /Durchgehendes Diktat/, 'a language refresh keeps the session text');
		v.setState('idle');
		assert.strictEqual(tray().state, 'idle');
	});

	test('showTemplate names the template until the dictation ends (VERBA-88)', () => {
		const invoke = sinon.stub().resolves(undefined);
		const v = createVisualization(invoke);
		const last = (cmd: string) => invoke.getCalls().filter((c) => c.args[0] === cmd).pop()?.args[1];

		v.showTemplate('E-Mail');
		assert.strictEqual(invoke.callCount, 0, 'ignored while idle');

		v.setState('recording');
		v.showTemplate('E-Mail');
		assert.strictEqual(last('set_hud_state').label, 'Aufnahme · E-Mail');
		assert.strictEqual(last('set_tray_state').tooltip, 'Verba — Aufnahme · Vorlage: E-Mail');

		v.setState('recording', true);
		assert.strictEqual(last('set_hud_state').label, 'E-Mail · Tippen stoppt', 'kept when the recording latches');

		v.setState('processing');
		v.showCleanupProgress(7);
		const hudCalls = invoke.getCalls().filter((c) => c.args[0] === 'set_hud_state').length;
		v.showTemplate('JavaDoc');
		assert.match(last('set_tray_state').tooltip, /Vorlage: JavaDoc$/);
		assert.strictEqual(invoke.getCalls().filter((c) => c.args[0] === 'set_hud_state').length, hudCalls, 'progress label stays');

		for (const end of [() => v.setState('idle'), () => v.showMessage(HUD_MESSAGES.noSpeech)]) {
			end();
			v.setState('recording');
			assert.strictEqual(last('set_hud_state').label, 'Aufnahme …', 'forgotten after the dictation');
			v.showTemplate('E-Mail');
		}

		v.showContinuous();
		invoke.resetHistory();
		v.showTemplate('E-Mail');
		assert.strictEqual(invoke.callCount, 0, 'neither HUD nor tray during a continuous dictation');
	});

	test('a long template name is cut, the stop hint never (VERBA-88)', () => {
		assert.strictEqual(presentationFor('recording', true, 'Agent Instruction').hudLabel, 'Agent Instr… · Tippen stoppt');
		assert.strictEqual(presentationFor('recording', false, 'Agent Instruction').hudLabel, 'Aufnahme · Agent Instruction');
		assert.match(presentationFor('recording', true, 'Agent Instruction').trayTooltip, /Vorlage: Agent Instruction$/);
	});
});
