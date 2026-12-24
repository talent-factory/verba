import * as assert from 'assert';
import * as sinon from 'sinon';

import { NoSpeechError } from '@verba/core';

import { DictationController, type CleanupMeta, type ControllerDeps } from '../../controller';
import { createDeps } from './controller.test';

/** Cost tracking (VERBA-51): what the controller records per dictation. */
function setup(overrides: Partial<ControllerDeps> = {}) {
	const deps = createDeps();
	const costs = { init: sinon.stub().resolves(), trackDeepgram: sinon.stub(), trackClaude: sinon.stub() };
	const takeBilledAudioSec = sinon.stub().returns(undefined);
	const all = {
		...deps,
		deepgram: { ...deps.deepgram, takeBilledAudioSec },
		costs,
		...overrides,
	};
	const controller = new DictationController(all as unknown as ControllerDeps);
	return { deps: all, costs, takeBilledAudioSec, controller };
}

async function dictate(controller: DictationController): Promise<void> {
	await controller.handleHotkey();
	await controller.handleHotkey();
}

suite('DictationController: cost tracking (VERBA-51)', () => {
	test('init builds the cost tracking after the store loaded', async () => {
		const t = setup();
		await t.controller.init();
		sinon.assert.callOrder(t.deps.store.init as sinon.SinonStub, t.costs.init);
	});

	test('a failing cost init does not fail startup', async () => {
		const t = setup();
		t.costs.init.rejects(new Error('no store'));
		await t.controller.init();
	});

	test('records the billed Deepgram audio and the Claude tokens of a dictation', async () => {
		const t = setup();
		t.takeBilledAudioSec.onFirstCall().returns(42);
		t.deps.cleanup.process = sinon.stub().callsFake(async (_t: string, _c: unknown, _s: unknown, meta?: CleanupMeta) => {
			if (meta) { meta.usage = { inputTokens: 900, outputTokens: 120 }; }
			return 'cleaned text';
		});
		await dictate(t.controller);
		sinon.assert.calledOnceWithExactly(t.costs.trackDeepgram, 42);
		sinon.assert.calledOnceWithExactly(t.costs.trackClaude, 900, 120);
	});

	test('an empty transcript (no speech) still records the billed Deepgram audio', async () => {
		const t = setup();
		t.takeBilledAudioSec.onFirstCall().returns(3);
		t.deps.deepgram.transcribe = sinon.stub().rejects(new NoSpeechError('no speech'));
		await dictate(t.controller);
		sinon.assert.calledOnceWithExactly(t.costs.trackDeepgram, 3);
		sinon.assert.notCalled(t.costs.trackClaude);
	});

	test('a failed (unbilled) Deepgram call records nothing', async () => {
		const t = setup();
		t.deps.deepgram.transcribe = sinon.stub().rejects(new Error('Transcription failed (500)'));
		await dictate(t.controller);
		sinon.assert.notCalled(t.costs.trackDeepgram);
		sinon.assert.notCalled(t.costs.trackClaude);
	});

	test('a cleanup that billed nothing (error, skipped) records no Claude cost', async () => {
		const t = setup();
		t.takeBilledAudioSec.onFirstCall().returns(10);
		t.deps.cleanup.process = sinon.stub().rejects(new Error('Post-processing failed'));
		await dictate(t.controller);
		sinon.assert.calledOnce(t.costs.trackDeepgram);
		sinon.assert.notCalled(t.costs.trackClaude);
	});

	test('a throwing cost tracker never costs the user the dictation', async () => {
		const t = setup();
		t.takeBilledAudioSec.returns(5);
		t.costs.trackDeepgram.throws(new Error('boom'));
		await dictate(t.controller);
		sinon.assert.calledWith(t.deps.delivery.paste as sinon.SinonStub, 'cleaned text');
	});

	test('a cleanup still running after its timeout finds the flow settled (records its own tokens)', async () => {
		let lateMeta: CleanupMeta | undefined;
		let finish: () => void = () => {};
		const t = setup({ cleanupTimeoutMs: 5 } as Partial<ControllerDeps>);
		t.deps.cleanup.process = sinon.stub().callsFake((_t: string, _c: unknown, _s: unknown, meta?: CleanupMeta) => {
			lateMeta = meta;
			return new Promise<string>((resolve) => { finish = () => resolve('late'); });
		});
		await dictate(t.controller);
		assert.strictEqual(lateMeta?.settled, true, 'the host sees the flow is over');
		sinon.assert.notCalled(t.costs.trackClaude);
		sinon.assert.calledWith(t.deps.delivery.paste as sinon.SinonStub, 'raw transcript');
		finish();
	});

	test('Esc discards the recording without any cost', async () => {
		const t = setup();
		await t.controller.handleHotkey(); // start
		await t.controller.handleCancel(); // Esc
		await new Promise((r) => setTimeout(r, 0));
		sinon.assert.notCalled(t.deps.deepgram.transcribe as sinon.SinonStub);
		sinon.assert.notCalled(t.takeBilledAudioSec);
		sinon.assert.notCalled(t.costs.trackDeepgram);
		sinon.assert.notCalled(t.costs.trackClaude);
	});
});
