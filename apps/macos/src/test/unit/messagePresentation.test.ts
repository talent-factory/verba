import * as assert from 'assert';
import { HUD_MESSAGES, accentForSeverity } from '../../visualization/messagePresentation';

suite('messagePresentation', () => {
	test('accentForSeverity maps warn to amber and error to red', () => {
		assert.strictEqual(accentForSeverity('warn'), '#f5a623');
		assert.strictEqual(accentForSeverity('error'), '#e5484d');
	});

	test('HUD_MESSAGES carries the approved copy, severity and per-message icon', () => {
		assert.deepStrictEqual(HUD_MESSAGES.secureInput, { labelKey: 'hud.secureInput', severity: 'warn', icon: '⚠' });
		assert.deepStrictEqual(HUD_MESSAGES.noSpeech, { labelKey: 'hud.noSpeech', severity: 'error', icon: '🔇' });
		assert.deepStrictEqual(HUD_MESSAGES.deliveryFailed, { labelKey: 'hud.deliveryFailed', severity: 'error', icon: '⚠' });
		assert.deepStrictEqual(HUD_MESSAGES.cancelled, { labelKey: 'hud.cancelled', severity: 'warn', icon: '✕' });
		assert.deepStrictEqual(HUD_MESSAGES.submitSkipped, { labelKey: 'hud.submitSkipped', severity: 'warn', icon: '↵' });
	});
});
