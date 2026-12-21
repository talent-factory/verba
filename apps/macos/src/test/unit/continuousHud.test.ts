import * as assert from 'assert';
import * as sinon from 'sinon';
import { ContinuousHud } from '../../visualization/continuousHud';
import { HUD_MESSAGES } from '../../visualization/messagePresentation';

const MS = 5000;

suite('ContinuousHud (VERBA-71)', () => {
	let clock: sinon.SinonFakeTimers;
	let calls: string[];
	let active: boolean;
	let idle: boolean;
	let hud: ContinuousHud;

	setup(() => {
		clock = sinon.useFakeTimers();
		calls = [];
		active = true;
		idle = true;
		hud = new ContinuousHud({
			showContinuous: () => calls.push('session'),
			showPreview: (text) => calls.push(`preview:${text}`),
			showHudMessage: () => calls.push('hudMessage'),
			showMessage: () => calls.push('message'),
			setIdle: () => calls.push('idle'),
			sessionActive: () => active,
			controllerIdle: () => idle,
			messageMs: MS,
		});
	});
	teardown(() => clock.restore());

	test('a preview shows at once while no message stands', () => {
		hud.showPreview('Hallo');
		hud.clearPreview();
		assert.deepStrictEqual(calls, ['preview:Hallo', 'session']);
	});

	test('a preview during a message is held and shown when the message ends', () => {
		hud.flash(HUD_MESSAGES.continuousHeld);
		hud.showPreview('Hallo');
		hud.showPreview('Hallo Welt');
		assert.deepStrictEqual(calls, ['hudMessage']);
		clock.tick(MS);
		assert.deepStrictEqual(calls, ['hudMessage', 'preview:Hallo Welt']);
	});

	test('a preview cleared during a message leaves the session label afterwards', () => {
		hud.flash(HUD_MESSAGES.continuousHeld);
		hud.showPreview('Hallo');
		hud.clearPreview();
		clock.tick(MS);
		assert.deepStrictEqual(calls, ['hudMessage', 'session']);
	});

	test('a new session start ends the message of the last session at once', () => {
		active = false;
		hud.flash(HUD_MESSAGES.cancelled);
		clock.tick(1000);
		active = true;
		hud.showContinuous();
		hud.showPreview('neu');
		clock.tick(MS);
		assert.deepStrictEqual(calls, ['message', 'session', 'preview:neu'], 'the old timer does nothing');
	});

	test('only the newest message timer acts', () => {
		hud.flash(HUD_MESSAGES.continuousHeld);
		clock.tick(3000);
		hud.flash(HUD_MESSAGES.deliveryFailed);
		clock.tick(2000); // the first message's time is up, the second's is not
		hud.showPreview('noch nicht');
		assert.deepStrictEqual(calls, ['hudMessage', 'hudMessage']);
		clock.tick(3000);
		assert.deepStrictEqual(calls, ['hudMessage', 'hudMessage', 'preview:noch nicht']);
	});

	test('after the session: idle when the controller is idle, untouched when a dictation runs', () => {
		active = false;
		hud.flash(HUD_MESSAGES.cancelled);
		clock.tick(MS);
		idle = false;
		hud.flash(HUD_MESSAGES.cancelled);
		clock.tick(MS);
		assert.deepStrictEqual(calls, ['message', 'idle', 'message']);
	});
});
