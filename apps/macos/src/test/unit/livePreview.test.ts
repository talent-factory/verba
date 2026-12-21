import * as assert from 'assert';
import * as sinon from 'sinon';
import { ObjectConfigProvider } from '@verba/core';
import { loadConfig } from '../../config/verbaConfig';
import {
	PREVIEW_INTERVAL_MS,
	PREVIEW_MAX_CHARS,
	PreviewThrottle,
	previewTail,
	resolveLivePreview,
} from '../../visualization/livePreview';

suite('previewTail (VERBA-71)', () => {
	test('a short text stays as it is, whitespace collapsed', () => {
		assert.strictEqual(previewTail('  Hallo   Welt '), 'Hallo Welt');
		assert.strictEqual(previewTail(''), '');
		assert.strictEqual(previewTail('   '), '');
	});

	test('a long text keeps its last whole words behind "…"', () => {
		const out = previewTail('eins zwei drei vier fünf sechs sieben acht neun zehn', 20);
		assert.strictEqual(out, '…acht neun zehn');
		assert.ok([...out].length <= 20);
	});

	test('exactly at the limit nothing is cut', () => {
		const text = 'a'.repeat(PREVIEW_MAX_CHARS);
		assert.strictEqual(previewTail(text), text);
	});

	test('the result never exceeds the limit', () => {
		const text = 'Das ist ein ziemlich langer diktierter Satz mit vielen einzelnen Wörtern darin';
		for (const max of [5, 12, 20, PREVIEW_MAX_CHARS]) {
			const out = previewTail(text, max);
			assert.ok([...out].length <= max, `${out} > ${max}`);
			assert.ok(out.startsWith('…'));
			assert.ok(text.endsWith(out.slice(1)), 'the end of what was said');
		}
	});

	test('one word longer than the limit keeps its end', () => {
		assert.strictEqual(previewTail('Donaudampfschifffahrtsgesellschaft', 10), '…ellschaft');
	});

	test('counts characters, not UTF-16 units', () => {
		assert.strictEqual(previewTail('😀😀😀', 3), '😀😀😀');
	});
});

suite('PreviewThrottle (VERBA-71)', () => {
	let clock: sinon.SinonFakeTimers;
	setup(() => { clock = sinon.useFakeTimers({ now: 10_000 }); });
	teardown(() => clock.restore());

	test('the first value is shown at once', () => {
		const show = sinon.stub();
		new PreviewThrottle<string>(show).push('a');
		sinon.assert.calledOnceWithExactly(show, 'a');
	});

	test('within the interval only the newest value is shown, at its end', () => {
		const show = sinon.stub();
		const t = new PreviewThrottle<string>(show);
		t.push('a');
		clock.tick(50);
		t.push('b');
		t.push('c');
		sinon.assert.calledOnce(show);
		clock.tick(PREVIEW_INTERVAL_MS - 51);
		sinon.assert.calledOnce(show);
		clock.tick(1);
		sinon.assert.calledTwice(show);
		sinon.assert.calledWith(show.secondCall, 'c');
		clock.tick(PREVIEW_INTERVAL_MS * 4);
		sinon.assert.calledTwice(show);
	});

	test('a steady stream is shown at most once per interval', () => {
		const show = sinon.stub();
		const t = new PreviewThrottle<number>(show);
		for (let i = 0; i < 100; i++) { t.push(i); clock.tick(10); }
		clock.tick(PREVIEW_INTERVAL_MS);
		// 1 s of pushes + the trailing one: ≈ one per 250 ms.
		assert.ok(show.callCount <= Math.ceil(1000 / PREVIEW_INTERVAL_MS) + 1, String(show.callCount));
		sinon.assert.calledWith(show.lastCall, 99);
	});

	test('after a quiet interval the next value is shown at once again', () => {
		const show = sinon.stub();
		const t = new PreviewThrottle<string>(show);
		t.push('a');
		clock.tick(PREVIEW_INTERVAL_MS);
		t.push('b');
		sinon.assert.calledTwice(show);
	});

	test('cancel drops the pending value: nothing is shown after it', () => {
		const show = sinon.stub();
		const t = new PreviewThrottle<string>(show);
		t.push('a');
		t.push('b');
		t.cancel();
		clock.tick(PREVIEW_INTERVAL_MS * 2);
		sinon.assert.calledOnceWithExactly(show, 'a');
		t.cancel(); // twice is harmless
	});
});

suite('resolveLivePreview (VERBA-71)', () => {
	let warn: sinon.SinonStub;
	setup(() => { warn = sinon.stub(console, 'warn'); });
	teardown(() => warn.restore());

	const resolve = (raw: Record<string, unknown>, malformed = false): boolean =>
		resolveLivePreview(new ObjectConfigProvider(raw), raw, malformed);

	test('absent → on', () => {
		assert.strictEqual(resolve({}), true);
		assert.strictEqual(resolve({ continuous: {} }), true);
		sinon.assert.notCalled(warn);
	});

	test('a boolean as written', () => {
		assert.strictEqual(resolve({ continuous: { livePreview: false } }), false);
		assert.strictEqual(resolve({ continuous: { livePreview: true } }), true);
		sinon.assert.notCalled(warn);
	});

	test('anything unclear reads as an opt-out, with a warning', () => {
		for (const raw of [
			{ continuous: { livePreview: 'false' } },
			{ continuous: { livePreview: 0 } },
			{ continuous: 'off' },
			{ continuous: null },
			{ continuous: [] },
			{ 'continuous.livePreview': true },
		]) {
			assert.strictEqual(resolve(raw as Record<string, unknown>), false, JSON.stringify(raw));
		}
		assert.ok(warn.callCount >= 6);
	});

	test('an unreadable config file → off', () => {
		assert.strictEqual(resolve({}, true), false);
	});

	test('loadConfig carries it as livePreview', async () => {
		assert.strictEqual((await loadConfig(sinon.stub().resolves('{}'))).livePreview, true);
		assert.strictEqual((await loadConfig(sinon.stub().resolves('{"continuous":{"livePreview":false}}'))).livePreview, false);
		assert.strictEqual((await loadConfig(sinon.stub().resolves('{ broken'))).livePreview, false);
	});
});
