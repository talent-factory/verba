import * as assert from 'assert';
import type { DetectedSurface } from '@verba/core';

import { deliver, type DeliveryPorts, type PasteOutcome } from '../../delivery';
import type { StartTarget } from '../../startTarget';

const on = (surface: DetectedSurface): StartTarget => ({ ...surface, id: 5, pid: 501 });
const PANE = on({ class: 'agent', agent: 'claude', paneId: 'wQ:p2' });
const AGENT_WITHOUT_PANE = on({ class: 'agent', agent: 'codex' });
const NOTES = on({ class: 'generic' });

/** Records the calls; `herdr`/`paste` are the answers. */
function ports(over: { herdr?: 'delivered' | 'delivered-not-submitted' | Error; paste?: PasteOutcome | Error; accessibility?: boolean } = {}) {
	const calls: string[] = [];
	const answer = <T>(value: T | Error): T => { if (value instanceof Error) { throw value; } return value; };
	const p: DeliveryPorts = {
		herdrSend: async (paneId, _text, submit) => {
			calls.push(`herdr:${paneId}:${submit}`);
			return answer(over.herdr ?? 'delivered');
		},
		paste: async (_text, targetId, { submit, bringToFront }) => {
			calls.push(`paste:${targetId}${submit ? ':enter' : ''}${bringToFront ? '' : ':stay'}`);
			return answer(over.paste ?? 'pasted');
		},
		hasAccessibility: async () => over.accessibility ?? true,
	};
	return { p, calls };
}

suite('deliver', () => {
	test('an agent pane gets the text by its id, with Enter only on submit', async () => {
		const { p, calls } = ports();
		assert.strictEqual(await deliver('run tests', 'submit', PANE, p), 'herdr');
		assert.strictEqual(await deliver('hello', 'insert', PANE, p), 'herdr');
		assert.deepStrictEqual(calls, ['herdr:wQ:p2:true', 'herdr:wQ:p2:false']);
	});

	test('herdr typed the text but Enter failed → not-submitted, never pasted a second time', async () => {
		const { p, calls } = ports({ herdr: 'delivered-not-submitted' });
		assert.strictEqual(await deliver('run tests', 'submit', PANE, p), 'not-submitted');
		assert.deepStrictEqual(calls, ['herdr:wQ:p2:true']);
	});

	test('herdr rejects (nothing landed) → pasted once into the start target', async () => {
		const { p, calls } = ports({ herdr: new Error('herdr down') });
		assert.strictEqual(await deliver('run tests', 'submit', PANE, p), 'pasted');
		assert.deepStrictEqual(calls, ['herdr:wQ:p2:true', 'paste:5:enter']);
	});

	test('an agent without a pane id is pasted into, with Enter on submit', async () => {
		const { p, calls } = ports();
		assert.strictEqual(await deliver('go', 'submit', AGENT_WITHOUT_PANE, p), 'pasted');
		assert.deepStrictEqual(calls, ['paste:5:enter']);
	});

	test('submit elsewhere: pasted without Enter and reported as not sent (VERBA-58)', async () => {
		const { p, calls } = ports();
		assert.strictEqual(await deliver('note', 'submit', NOTES, p), 'pasted-no-submit');
		assert.strictEqual(await deliver('note', 'insert', NOTES, p), 'pasted');
		assert.deepStrictEqual(calls, ['paste:5', 'paste:5']);
	});

	test('an unknown start target is passed on as such: the native side pastes nowhere', async () => {
		const { p, calls } = ports({ paste: 'target-lost' });
		assert.strictEqual(await deliver('x', 'submit', null, p), 'target-lost');
		assert.deepStrictEqual(calls, ['paste:null']);
	});

	test('without bringToFront the target must be in front already (continuous dictation)', async () => {
		const { p, calls } = ports();
		await deliver('x', 'insert', NOTES, p, false);
		assert.deepStrictEqual(calls, ['paste:5:stay']);
	});

	for (const outcome of ['secure-input', 'focus-changed', 'target-lost', 'not-submitted'] as const) {
		test(`${outcome} is reported as it is, on every surface`, async () => {
			for (const target of [AGENT_WITHOUT_PANE, NOTES]) {
				assert.strictEqual(await deliver('x', 'submit', target, ports({ paste: outcome }).p), outcome);
			}
		});
	}

	test('a failed paste rejects', async () => {
		await assert.rejects(deliver('x', 'insert', NOTES, ports({ paste: new Error('boom') }).p), /boom/);
	});

	test('missing Accessibility stops only the paste, never herdr', async () => {
		const { p, calls } = ports({ accessibility: false });
		assert.strictEqual(await deliver('x', 'submit', PANE, p), 'herdr');
		assert.strictEqual(await deliver('x', 'insert', NOTES, p), 'needs-accessibility');
		assert.deepStrictEqual(calls, ['herdr:wQ:p2:true']);
	});
});
