import * as assert from 'assert';

import { keytermTruncation, KeytermTruncationNotice } from '../../keytermTruncation';

suite('keytermTruncation (VERBA-84)', () => {
	test('is undefined when every term was sent', () => {
		assert.strictEqual(keytermTruncation(3, 3), undefined);
		assert.strictEqual(keytermTruncation(0, 0), undefined);
		assert.deepStrictEqual(keytermTruncation(0, 1), { sent: 0, total: 1 });
	});

	test('reports a glossary once, also after another one in between', () => {
		const notice = new KeytermTruncationNotice();
		const a = ['a', 'b', 'c'];
		const b = ['x', 'y'];
		assert.deepStrictEqual(notice.check(a, 'de', 2), { sent: 2, total: 3 });
		assert.strictEqual(notice.check(a, 'de', 2), undefined);
		assert.deepStrictEqual(notice.check(b, 'de', 1), { sent: 1, total: 2 });
		assert.strictEqual(notice.check([...a], 'de', 2), undefined);
	});

	test('reports again for another language or a changed glossary', () => {
		const notice = new KeytermTruncationNotice();
		notice.check(['a', 'b'], 'de', 1);
		assert.ok(notice.check(['a', 'b'], 'multi', 1));
		assert.ok(notice.check(['b', 'a'], 'de', 1));
	});

	test('a complete glossary is silent and does not use up the notice', () => {
		const notice = new KeytermTruncationNotice();
		// 5 sent of 2 glossary terms plus hints: only hints were cut.
		assert.strictEqual(notice.check(['a', 'b'], 'de', 5), undefined);
		assert.strictEqual(notice.check(['a', 'b'], 'de', 2), undefined);
		assert.ok(notice.check(['a', 'b'], 'de', 1));
	});
});
