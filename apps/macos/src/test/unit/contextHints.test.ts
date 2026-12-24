import * as assert from 'assert';
import * as sinon from 'sinon';

import { truncateKeyterms } from '@verba/core';

import { DictationController, type ControllerDeps } from '../../controller';
import { MAX_CONTEXT_TERMS, mergeTerms, resolveContextHintsEnabled } from '../../contextHints';
import { loadConfig } from '../../config/verbaConfig';
import { createDeps } from './controller.test';
import { useUiLanguage } from './uiLanguageHook';

const never = <T>(): Promise<T> => new Promise<T>(() => {});

suite('contextHints: mergeTerms', () => {
	test('keeps the glossary first and complete, then appends new hints', () => {
		assert.deepStrictEqual(
			mergeTerms(['Verba', 'Deepgram'], ['truncateKeyterms', 'MAX_TERMS']),
			['Verba', 'Deepgram', 'truncateKeyterms', 'MAX_TERMS'],
		);
	});

	test('drops hints already in the glossary or repeated, case-insensitively', () => {
		assert.deepStrictEqual(
			mergeTerms(['fooBar'], ['FOOBAR', ' bazQux ', 'bazqux', '', '  ']),
			['fooBar', 'bazQux'],
		);
	});

	test('returns the glossary unchanged without hints', () => {
		const glossary = ['Verba'];
		assert.strictEqual(mergeTerms(glossary, []), glossary);
	});

	test('caps the hints, never the glossary', () => {
		const glossary = Array.from({ length: 50 }, (_, i) => `gloss${i}`);
		const hints = Array.from({ length: 100 }, (_, i) => `hintTerm${i}`);
		const merged = mergeTerms(glossary, hints);
		assert.strictEqual(merged.length, 50 + MAX_CONTEXT_TERMS);
		assert.deepStrictEqual(merged.slice(0, 50), glossary);
	});

	test('the keyterm budget cuts hints before glossary terms', () => {
		const glossary = ['Verba', 'Deepgram', 'Anthropic'];
		const hints = Array.from({ length: 40 }, (_, i) => `someLongIdentifierName${i}`);
		const keyterms = truncateKeyterms(mergeTerms(glossary, hints));
		assert.deepStrictEqual(keyterms.slice(0, 3), ['Verba', 'Deepgram', 'Anthropic']);
		assert.ok(keyterms.length < 3 + hints.length, 'the budget trimmed the hints');
	});
});

suite('contextHints: transcription.contextHints', () => {
	const resolve = resolveContextHintsEnabled;

	test('opt-in (VERBA-73): off when absent, as written when a boolean', () => {
		assert.strictEqual(resolve({}), false);
		assert.strictEqual(resolve({ transcription: {} }), false);
		assert.strictEqual(resolve({ transcription: { provider: 'local' } }), false);
		assert.strictEqual(resolve({ transcription: { contextHints: true } }), true);
		assert.strictEqual(resolve({ transcription: { contextHints: false } }), false);
	});

	test('only the boolean true turns them on', () => {
		assert.strictEqual(resolve({ transcription: { contextHints: 'true' } }), false);
		assert.strictEqual(resolve({ transcription: { contextHints: 1 } }), false);
		assert.strictEqual(resolve({ transcription: { contextHints: 'false' } }), false);
	});

	test('a flat key or a non-object transcription is off', () => {
		assert.strictEqual(resolve({ 'transcription.contextHints': false }), false);
		assert.strictEqual(resolve({ 'transcription.contextHints': true }), false);
		assert.strictEqual(resolve({ 'transcription.contextHints': true, transcription: { contextHints: true } }), false);
		assert.strictEqual(resolve({ transcription: 'deepgram' }), false);
		assert.strictEqual(resolve({ transcription: null }), false);
	});

	test('loadConfig: off when absent or while config.json is malformed', async () => {
		assert.strictEqual((await loadConfig(async () => '{ not json')).contextHints, false);
		assert.strictEqual((await loadConfig(async () => '{}')).contextHints, false);
		assert.strictEqual((await loadConfig(async () => '{"transcription":{"contextHints":false}}')).contextHints, false);
		assert.strictEqual((await loadConfig(async () => '{"transcription":{"contextHints":true}}')).contextHints, true);
		// Unlike the provider, an unreadable file never keeps an earlier opt-in.
		const previous = { provider: 'deepgram', localModel: 'base', contextHints: true } as const;
		assert.strictEqual((await loadConfig(async () => '{ not json', () => {}, previous)).contextHints, false);
		const unreadable = loadConfig(async () => { throw new Error('EACCES'); }, () => {}, previous);
		assert.strictEqual(await unreadable.then((c) => c.contextHints, () => false), false);
	});
});

suite('contextHints: DictationController', () => {
	useUiLanguage('en');

	function make(capture: () => Promise<string[]>, extra: Partial<ControllerDeps> = {}) {
		const deps = createDeps();
		const contextHints = { capture: sinon.spy(capture) };
		const controller = new DictationController({
			...(deps as unknown as ControllerDeps),
			contextHints,
			contextHintsWaitMs: 20,
			...extra,
		});
		return { deps, controller, contextHints };
	}

	async function dictate(controller: DictationController): Promise<void> {
		await controller.handleHotkey();
		await controller.handleHotkey();
	}

	test('hints collected at the start reach the transcription', async () => {
		const { deps, controller, contextHints } = make(async () => ['fooBar', 'MAX_TERMS']);

		await dictate(controller);

		assert.strictEqual(contextHints.capture.callCount, 1);
		assert.deepStrictEqual(deps.deepgram.transcribe.firstCall.args[2], ['fooBar', 'MAX_TERMS']);
	});

	test('the collection starts before start_capture resolves (it never delays the recording)', async () => {
		const deps = createDeps();
		let startCaptureCalled = false;
		(deps.invoke as unknown as sinon.SinonStub).withArgs('start_capture').callsFake(async () => {
			startCaptureCalled = true;
		});
		let captureSawStart: boolean | undefined;
		const controller = new DictationController({
			...(deps as unknown as ControllerDeps),
			contextHints: { capture: async () => { captureSawStart = startCaptureCalled; return []; } },
		});

		await controller.handleHotkey();

		assert.strictEqual(captureSawStart, false);
	});

	test('a collection that never settles costs at most the wait, then transcribes without hints', async () => {
		const { deps, controller } = make(never);

		await dictate(controller);

		assert.strictEqual(deps.deepgram.transcribe.callCount, 1);
		assert.deepStrictEqual(deps.deepgram.transcribe.firstCall.args[2], []);
		assert.strictEqual(deps.ui.setPhase.calledWith('Idle.'), true);
		assert.strictEqual(deps.notifier.error.called, false);
	});

	test('a failing collection (rejects or throws) only means no hints', async () => {
		for (const capture of [
			() => Promise.reject(new Error('ax broke')),
			(): Promise<string[]> => { throw new Error('sync throw'); },
		]) {
			const { deps, controller } = make(capture);

			await dictate(controller);

			assert.deepStrictEqual(deps.deepgram.transcribe.firstCall.args[2], []);
			assert.strictEqual(deps.notifier.error.called, false);
		}
	});

	test('without the port the transcription gets no hints', async () => {
		const deps = createDeps();
		const controller = new DictationController(deps as unknown as ControllerDeps);

		await dictate(controller);

		assert.deepStrictEqual(deps.deepgram.transcribe.firstCall.args[2], []);
	});

	test('Esc drops the hints: the next dictation uses its own', async () => {
		const batches = [['firstOnly'], ['secondOnly']];
		const { deps, controller } = make(async () => batches.shift() ?? []);

		await controller.handleHotkey();
		await controller.handleCancel();
		await dictate(controller);

		assert.strictEqual(deps.deepgram.transcribe.callCount, 1);
		assert.deepStrictEqual(deps.deepgram.transcribe.firstCall.args[2], ['secondOnly']);
	});

	test('a failed start_capture keeps no hints for the next dictation', async () => {
		const batches = [['stale_term'], ['freshTerm']];
		const { deps, controller } = make(async () => batches.shift() ?? []);
		const invoke = deps.invoke as unknown as sinon.SinonStub;
		invoke.withArgs('start_capture').onFirstCall().rejects(new Error('no mic'));
		invoke.withArgs('start_capture').onSecondCall().resolves(undefined);

		await controller.handleHotkey();
		await dictate(controller);

		assert.deepStrictEqual(deps.deepgram.transcribe.firstCall.args[2], ['freshTerm']);
	});
});
