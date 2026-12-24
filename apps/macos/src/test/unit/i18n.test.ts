import * as assert from 'assert';
import * as sinon from 'sinon';

import { LOCALE_TABLES, syncUiLanguage, t, toUiLang, uiLanguage, uiLocale } from '../../i18n';
import { presentationFor } from '../../visualization/statePresentation';
import { createVisualization } from '../../visualization/visualization';
import { HUD_MESSAGES } from '../../visualization/messagePresentation';
import { COST_TEXT } from '../../costs/costText';
import { entryMeta, formatTime, insertLabel, reinsertMessage } from '../../history/historyModel';
import type { HistoryEntry } from '../../history/historyEntry';
import { useUiLanguage } from './uiLanguageHook';

const placeholders = (s: string): string[] => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();

suite('i18n tables (VERBA-50)', () => {
	test('German and English have the same keys', () => {
		assert.deepStrictEqual(Object.keys(LOCALE_TABLES.en).sort(), Object.keys(LOCALE_TABLES.de).sort());
	});

	test('every key has the same placeholders in both languages and no empty text', () => {
		for (const key of Object.keys(LOCALE_TABLES.de) as (keyof typeof LOCALE_TABLES.de)[]) {
			assert.deepStrictEqual(placeholders(LOCALE_TABLES.en[key]), placeholders(LOCALE_TABLES.de[key]), key);
			assert.ok(LOCALE_TABLES.de[key].trim() && LOCALE_TABLES.en[key].trim(), key);
		}
	});

	test('toUiLang accepts only de and en', () => {
		assert.strictEqual(toUiLang('de'), 'de');
		assert.strictEqual(toUiLang('en'), 'en');
		for (const bad of ['auto', 'fr', '', null, undefined, 1]) {
			assert.strictEqual(toUiLang(bad), undefined, String(bad));
		}
	});
});

suite('i18n in German', () => {
	useUiLanguage('de');

	test('fills placeholders and keeps unknown ones', () => {
		assert.strictEqual(t('cost.trayLine', { session: '$1', month: '$2' }), 'Kosten: Session $1 · Monat $2');
		assert.strictEqual(t('cost.trayLine', { session: '$1' }), 'Kosten: Session $1 · Monat {month}');
		assert.strictEqual(uiLocale(), 'de-CH');
	});
});

suite('i18n in English', () => {
	useUiLanguage('en');

	test('tray and HUD texts follow the language', () => {
		assert.strictEqual(presentationFor('idle').trayTooltip, 'Verba — ready');
		assert.strictEqual(presentationFor('recording').hudLabel, 'Recording …');
		assert.match(presentationFor('recording', true).trayTooltip, /tap right ⌘\/⌥ to stop, Esc discards/);
		assert.strictEqual(presentationFor('processing').hudLabel, 'Processing with Claude …');
	});

	test('a HUD message is rendered in the language active when it is shown', () => {
		const invoke = sinon.stub().resolves(undefined);
		createVisualization(invoke).showMessage(HUD_MESSAGES.noSpeech);
		const msg = invoke.getCalls().find((c) => c.args[0] === 'set_hud_message');
		assert.strictEqual(msg!.args[1].label, 'No speech detected');
	});

	test('cost texts and locale follow the language', () => {
		assert.strictEqual(COST_TEXT.trayLine('$0.01', '$0.20'), 'Costs: session $0.01 · month $0.20');
		assert.strictEqual(COST_TEXT.scopeMonth, 'Month');
		assert.strictEqual(COST_TEXT.category.Processing, 'Cleanup');
		assert.strictEqual(COST_TEXT.locale, 'en-US');
	});

	test('history texts follow the language', () => {
		const now = Date.UTC(2026, 11, 20, 12, 0, 0);
		assert.strictEqual(formatTime(now - 5_000, now), 'just now');
		assert.strictEqual(formatTime(now - 5 * 60_000, now), '5 min ago');
		assert.strictEqual(insertLabel('Slack'), 'Insert into Slack (⌘↩)');
		assert.strictEqual(insertLabel(null), 'Insert (⌘↩)');
		assert.match(reinsertMessage('copied') ?? '', /copied to the clipboard/);
		const entry = {
			targetAppName: null, targetBundleId: null, templateName: null, cleanupStatus: 'skipped',
			delivery: 'failed', hasAudio: false,
		} as unknown as HistoryEntry;
		assert.strictEqual(entryMeta(entry), 'unknown app · Raw text · not inserted');
	});
});

suite('syncUiLanguage', () => {
	useUiLanguage('de');

	test('applies the host language and reports a change only once', async () => {
		const invoke = sinon.stub().resolves('en');
		assert.strictEqual(await syncUiLanguage(invoke), true);
		assert.strictEqual(uiLanguage(), 'en');
		assert.strictEqual(await syncUiLanguage(invoke), false);
		sinon.assert.calledWith(invoke, 'ui_language');
	});

	test('keeps the language on an unknown reply or a failed call', async () => {
		assert.strictEqual(await syncUiLanguage(sinon.stub().resolves('fr')), false);
		const before = uiLanguage();
		const warn = sinon.stub(console, 'warn');
		try {
			assert.strictEqual(await syncUiLanguage(sinon.stub().rejects(new Error('ipc down'))), false);
			assert.ok(warn.called);
		} finally {
			warn.restore();
		}
		assert.strictEqual(uiLanguage(), before);
	});
});
