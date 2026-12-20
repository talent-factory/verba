import * as assert from 'assert';
import { HUD_MESSAGES, accentForSeverity } from '../../visualization/messagePresentation';
import { LOCALE_TABLES } from '../../i18n';

const de: Record<string, string> = LOCALE_TABLES.de;
const en: Record<string, string> = LOCALE_TABLES.en;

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

	test('every HUD message label exists in both languages (a typo would show the raw key)', () => {
		for (const [name, msg] of Object.entries(HUD_MESSAGES)) {
			assert.ok(msg.labelKey in de, `${name}: ${msg.labelKey} missing in de.json`);
			assert.ok(msg.labelKey in en, `${name}: ${msg.labelKey} missing in en.json`);
		}
	});

	test('the local-cleanup HUD messages all say "simplified" (VERBA-15)', () => {
		for (const msg of [HUD_MESSAGES.localCleanup, HUD_MESSAGES.cleanupOfflineFallback, HUD_MESSAGES.offlineAllLocal]) {
			assert.match(de[msg.labelKey], /vereinfacht/);
			assert.match(en[msg.labelKey], /simplified/);
		}
	});
});
