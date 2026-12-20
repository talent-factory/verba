import * as assert from 'assert';

import { SerialQueue } from '../../adapters/serialQueue';

suite('SerialQueue', () => {
	test('runs tasks one at a time in call order, even if an earlier one is slower', async () => {
		const q = new SerialQueue();
		const log: string[] = [];
		let releaseFirst: () => void = () => {};
		const first = q.run(() => new Promise<void>((r) => { releaseFirst = () => { log.push('first'); r(); }; }));
		const second = q.run(async () => { log.push('second'); });
		await new Promise((r) => setTimeout(r, 0));
		assert.deepStrictEqual(log, [], 'the second waits for the first');
		releaseFirst();
		await Promise.all([first, second]);
		assert.deepStrictEqual(log, ['first', 'second']);
	});

	test('a failing task rejects only itself; the next one still runs', async () => {
		const q = new SerialQueue();
		const failed = q.run(() => Promise.reject(new Error('disk full')));
		const next = q.run(async () => 'ok');
		await assert.rejects(failed, /disk full/);
		assert.strictEqual(await next, 'ok');
	});
});
