import * as assert from 'assert';
import type { HistoryEntry } from '../../history/historyEntry';
import {
	LatestOnly, debounce, entryMeta, excerpt, formatTime, moveSelection, reinsertHidesWindow, reinsertMessage,
} from '../../history/historyModel';

function entry(over: Partial<HistoryEntry> = {}): HistoryEntry {
	return {
		id: 1, timestamp: 0, rawTranscript: 'raw', cleanedText: 'clean', templateName: 'Commit Message',
		cleanupStatus: 'cleaned', delivery: 'pasted', intent: 'insert', targetBundleId: 'com.apple.TextEdit',
		targetAppName: 'TextEdit', detectedLanguage: 'de', hasAudio: false, ...over,
	};
}

suite('historyModel (VERBA-13)', () => {
	test('formatTime: relative, today, yesterday, older', () => {
		const now = new Date(2026, 11, 19, 12, 0, 0).getTime();
		assert.strictEqual(formatTime(now - 5_000, now), 'gerade eben');
		assert.strictEqual(formatTime(now - 5 * 60_000, now), 'vor 5 Min.');
		assert.strictEqual(formatTime(new Date(2026, 11, 19, 8, 7).getTime(), now), '08:07');
		assert.strictEqual(formatTime(new Date(2026, 11, 18, 23, 59).getTime(), now), 'gestern 23:59');
		assert.strictEqual(formatTime(new Date(2026, 0, 2, 9, 0).getTime(), now), '02.01.2026');
	});

	test('excerpt collapses whitespace and cuts with an ellipsis', () => {
		assert.strictEqual(excerpt('a\n  b\tc'), 'a b c');
		assert.strictEqual(excerpt('abcdef', 4), 'abc…');
		assert.strictEqual(excerpt('abcd', 4), 'abcd');
	});

	test('entryMeta names app, template and unusual delivery', () => {
		assert.strictEqual(entryMeta(entry()), 'TextEdit · Commit Message');
		assert.strictEqual(
			entryMeta(entry({ targetAppName: null, targetBundleId: null, templateName: null, cleanupStatus: 'skipped', delivery: 'failed', hasAudio: true })),
			'unbekannte App · Rohtext · nicht eingefügt · 🎙',
		);
		assert.strictEqual(entryMeta(entry({ targetAppName: null, delivery: 'shown' })), 'com.apple.TextEdit · Commit Message · nur angezeigt');
	});

	test('reinsert outcomes: only pasted is silent; hidden-window outcomes are flagged', () => {
		assert.strictEqual(reinsertMessage('pasted'), null);
		for (const o of ['secure-input', 'copied', 'needs-accessibility', 'focus-lost'] as const) {
			assert.ok(reinsertMessage(o), o);
		}
		assert.match(reinsertMessage('focus-lost') ?? '', /nichts eingefügt/);
		assert.strictEqual(reinsertHidesWindow('pasted'), true);
		assert.strictEqual(reinsertHidesWindow('secure-input'), true);
		assert.strictEqual(reinsertHidesWindow('focus-lost'), false);
		assert.strictEqual(reinsertHidesWindow('copied'), false);
	});

	test('moveSelection clamps and starts from the ends', () => {
		assert.strictEqual(moveSelection(-1, 1, 3), 0);
		assert.strictEqual(moveSelection(-1, -1, 3), 2);
		assert.strictEqual(moveSelection(2, 1, 3), 2);
		assert.strictEqual(moveSelection(0, -1, 3), 0);
		assert.strictEqual(moveSelection(1, 1, 3), 2);
		assert.strictEqual(moveSelection(0, 1, 0), -1);
	});

	test('debounce runs once after the last trigger; flush runs a pending call now', () => {
		let calls = 0;
		const timers: (() => void)[] = [];
		const schedule = (f: () => void): (() => void) => {
			let live = true;
			timers.push(() => { if (live) { f(); } });
			return () => { live = false; };
		};
		const fireAll = (): void => { timers.splice(0).forEach((t) => t()); };
		const d = debounce(() => { calls++; }, 100, schedule);
		d.trigger(); d.trigger(); d.trigger();
		fireAll();
		assert.strictEqual(calls, 1);
		d.trigger();
		d.flush();
		assert.strictEqual(calls, 2);
		fireAll();
		assert.strictEqual(calls, 2, 'flushed call does not run again');
		d.flush();
		assert.strictEqual(calls, 2, 'nothing pending');
	});

	test('LatestOnly accepts only the newest ticket', () => {
		const l = new LatestOnly();
		const a = l.next();
		const b = l.next();
		assert.strictEqual(l.isLatest(a), false);
		assert.strictEqual(l.isLatest(b), true);
	});
});
