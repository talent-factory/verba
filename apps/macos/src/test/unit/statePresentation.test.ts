import * as assert from 'assert';

import { cleanupProgressLabel, presentationFor, setLocalCleanupActive } from '../../visualization/statePresentation';

suite('presentationFor', () => {
	test('idle → HUD hidden, idle tooltip, empty title', () => {
		const p = presentationFor('idle');
		assert.strictEqual(p.hudVisible, false);
		assert.strictEqual(p.trayTooltip, 'Verba — bereit');
		assert.strictEqual(p.trayTitle, '');
	});

	test('recording → HUD visible, red accent, mic icon', () => {
		const p = presentationFor('recording');
		assert.strictEqual(p.hudVisible, true);
		assert.strictEqual(p.hudIcon, '🎙');
		assert.strictEqual(p.hudLabel, 'Aufnahme …');
		assert.strictEqual(p.hudAccent, '#e5484d');
		assert.strictEqual(p.trayTooltip, 'Verba — Aufnahme');
		assert.strictEqual(p.trayTitle, '●');
	});

	test('latched recording (toggle/hotkey) → same look, but says how it ends (VERBA-11)', () => {
		const held = presentationFor('recording');
		const p = presentationFor('recording', true);
		assert.strictEqual(p.hudLabel, 'Aufnahme · Tippen stoppt');
		assert.match(p.trayTooltip, /antippen stoppt, Esc verwirft/);
		assert.notStrictEqual(p.hudLabel, held.hudLabel, 'distinguishable from a held recording');
		assert.strictEqual(p.hudIcon, held.hudIcon);
		assert.strictEqual(p.hudAccent, held.hudAccent);
		assert.strictEqual(p.trayTitle, held.trayTitle);
	});

	test('latched has no effect outside recording', () => {
		for (const state of ['idle', 'transcribing', 'processing'] as const) {
			assert.deepStrictEqual(presentationFor(state, true), presentationFor(state));
		}
	});

	test('transcribing → amber accent, record icon', () => {
		const p = presentationFor('transcribing');
		assert.strictEqual(p.hudVisible, true);
		assert.strictEqual(p.hudIcon, '⏺');
		assert.strictEqual(p.hudLabel, 'Transkribiere …');
		assert.strictEqual(p.hudAccent, '#f5a623');
		assert.strictEqual(p.trayTooltip, 'Verba — Transkribiere');
		assert.strictEqual(p.trayTitle, '…');
	});

	test('processing → blue accent, gear icon', () => {
		const p = presentationFor('processing');
		assert.strictEqual(p.hudVisible, true);
		assert.strictEqual(p.hudIcon, '⚙');
		assert.strictEqual(p.hudLabel, 'Verarbeite mit Claude …');
		assert.strictEqual(p.hudAccent, '#3b82f6');
		assert.strictEqual(p.trayTooltip, 'Verba — Verarbeite');
		assert.strictEqual(p.trayTitle, '…');
	});

	suite('local cleanup active (VERBA-15)', () => {
		teardown(() => setLocalCleanupActive(false));

		test('processing says "locally", the idle tooltip carries the simplified hint', () => {
			setLocalCleanupActive(true);
			assert.strictEqual(presentationFor('processing').hudLabel, 'Verarbeite lokal …');
			assert.strictEqual(presentationFor('idle').trayTooltip, 'Verba — bereit · Nur vereinfachte lokale Bereinigung aktiv');
		});

		test('switched off again: Claude label and the plain tooltip', () => {
			setLocalCleanupActive(true);
			setLocalCleanupActive(false);
			assert.strictEqual(presentationFor('processing').hudLabel, 'Verarbeite mit Claude …');
			assert.strictEqual(presentationFor('idle').trayTooltip, 'Verba — bereit');
		});
	});
});

suite('cleanupProgressLabel (VERBA-66)', () => {
	test('a count adds the characters received to the processing label', () => {
		assert.strictEqual(cleanupProgressLabel(42), 'Verarbeite mit Claude … 42 Zeichen');
	});

	test('0 = the plain processing label', () => {
		assert.strictEqual(cleanupProgressLabel(0), presentationFor('processing').hudLabel);
	});
});
