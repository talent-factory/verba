import * as assert from 'assert';
import type { HistoryEntry } from '../../history/historyEntry';
import {
	LatestOnly, debounce, entryMeta, excerpt, formatTime, insertLabel, moveSelection, reinsertHidesWindow, reinsertMessage,
	whenSettled,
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

	test('reinsert outcomes: hidden-window outcomes get no status line (Rust notifies), the others do', () => {
		for (const o of ['pasted', 'secure-input', 'paste-failed'] as const) {
			assert.strictEqual(reinsertHidesWindow(o), true, o);
			assert.strictEqual(reinsertMessage(o), null, o);
		}
		for (const o of ['copied', 'needs-accessibility', 'focus-lost'] as const) {
			assert.strictEqual(reinsertHidesWindow(o), false, o);
			assert.ok(reinsertMessage(o), o);
		}
		assert.match(reinsertMessage('focus-lost') ?? '', /nichts eingefügt/);
	});

	test('insert button names the real re-insert target, not the entry app', () => {
		assert.strictEqual(insertLabel('Slack'), 'In Slack einfügen (⌘↩)');
		assert.strictEqual(insertLabel(null), 'Einfügen (⌘↩)');
	});

	test('whenSettled waits for the latest search, also one started while waiting', async () => {
		const log: string[] = [];
		let resolveFirst!: () => void;
		let current: Promise<void> = new Promise<void>((r) => { resolveFirst = r; }).then(() => { log.push('first'); });
		let resolveSecond!: () => void;
		const done = whenSettled(() => current).then(() => { log.push('acted'); });
		// A newer search starts while the first is still running.
		current = new Promise<void>((r) => { resolveSecond = r; }).then(() => { log.push('second'); });
		resolveFirst();
		await new Promise((r) => setTimeout(r, 0));
		assert.deepStrictEqual(log, ['first'], 'must not act before the newer search settled');
		resolveSecond();
		await done;
		assert.deepStrictEqual(log, ['first', 'second', 'acted']);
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
