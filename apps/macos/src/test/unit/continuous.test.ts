import * as assert from 'assert';
import * as sinon from 'sinon';
import type { StartTarget } from '../../startTarget';
import { ContinuousSession, type ContinuousDeps, type PreviewEvent, type SessionSummary, type StartReply, type UtteranceEvent } from '../../continuous';
import type { CleanupMeta } from '../../controller';
import type { HistoryEntryInput, TargetApp } from '../../history/historyEntry';
import { HUD_MESSAGES } from '../../visualization/messagePresentation';
import { useUiLanguage } from './uiLanguageHook';

const TARGET_PID = 42;
const TEXTEDIT: TargetApp = { bundleId: 'com.apple.TextEdit', name: 'TextEdit', secureInput: false };

const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));
const never = <T>(): Promise<T> => new Promise<T>(() => {});

function summary(over: Partial<SessionSummary> = {}): SessionSummary {
	return { sessionId: 7, reason: 'stopped', audioSec: 12.5, utterances: 0, ...over };
}

function utterance(index: number, text: string): UtteranceEvent {
	return { sessionId: 7, index, text, detectedLanguage: 'de' };
}

function createDeps() {
	const invoke = sinon.stub();
	invoke.withArgs('continuous_start').resolves({ sessionId: 7, keytermsSent: 2 });
	invoke.withArgs('continuous_stop').callsFake(async () => summary());
	invoke.withArgs('continuous_cancel').callsFake(async () => summary({ reason: 'cancelled' }));
	invoke.withArgs('continuous_hold_text').resolves(undefined);
	const pasted: string[] = [];
	const deps = {
		invoke,
		provider: sinon.stub().returns('deepgram'),
		liveApiKey: sinon.stub().resolves('dg-key'),
		rejectApiKey: sinon.stub().resolves('key rejected'),
		keyterms: () => ({ keyterms: ['Verba:2', 'Deepgram'], fallback: ['Verba:2'] }),
		language: () => 'multi',
		cleanup: {
			prepareApiKey: sinon.stub().resolves(),
			process: sinon.stub().callsFake(async (t: string, _c: unknown, _s?: AbortSignal, meta?: CleanupMeta) => {
				if (meta) { meta.templateName = 'Default'; meta.usage = { inputTokens: 10, outputTokens: 5 }; }
				return `clean(${t})`;
			}),
		},
		delivery: {
			herdrSend: sinon.stub().resolves('delivered'),
			paste: sinon.stub().callsFake(async (text: string) => { pasted.push(text); return 'pasted'; }),
			hasAccessibility: sinon.stub().resolves(true),
		},
		captureTarget: sinon.stub().resolves({ class: 'generic', id: 5, pid: TARGET_PID, bundleId: TEXTEDIT.bundleId, name: TEXTEDIT.name } as StartTarget | null),
		targetInFront: sinon.stub().resolves(true),
		history: {
			// The app in front when an utterance is ready; the entry names the start target.
			captureTarget: sinon.stub().resolves({ ...TEXTEDIT, bundleId: 'other.app', name: 'Other' }),
			record: sinon.stub().resolves(),
		},
		costs: { init: sinon.stub().resolves(), trackDeepgram: sinon.stub(), trackClaude: sinon.stub() },
		notifier: { init: sinon.stub().resolves(), info: sinon.stub(), warn: sinon.stub(), error: sinon.stub() },
		ui: {
			showContinuous: sinon.stub(),
			flash: sinon.stub(),
			showPreview: sinon.stub(),
			clearPreview: sinon.stub(),
			setIdle: sinon.stub(),
			showAccessibilityOnboarding: sinon.stub().resolves(),
		},
		setDictationActive: sinon.stub(),
		livePreview: sinon.stub().returns(true),
		dictationBusy: sinon.stub().returns(false),
		cleanupTimeoutMs: 30,
		keyPrepTimeoutMs: 50,
		ioTimeoutMs: 30,
		endTimeoutMs: 50,
		utteranceWaitMs: 30,
		previewIntervalMs: 20,
	};
	return { deps, invoke, pasted };
}

function session(deps: ReturnType<typeof createDeps>['deps']): ContinuousSession {
	return new ContinuousSession(deps as unknown as ContinuousDeps);
}

async function started(): Promise<ReturnType<typeof createDeps> & { s: ContinuousSession }> {
	const made = createDeps();
	const s = session(made.deps);
	await s.toggle();
	return { ...made, s };
}

suite('ContinuousSession (VERBA-65)', () => {
	useUiLanguage('en');

	test('the project glossary is read once at start, before any key prompt, and used for stream and cleanup (VERBA-87)', async () => {
		const { deps, invoke } = createDeps();
		const capture = sinon.stub().resolves(['Verba', 'repoTerm']);
		const keyterms = sinon.stub().callsFake((g: string[] | null) => ({ keyterms: g ?? ['global'], fallback: null }));
		const s = session({ ...deps, projectGlossary: { capture }, keyterms } as unknown as typeof deps);
		await s.toggle();
		sinon.assert.calledOnce(capture);
		assert.ok(capture.calledBefore(deps.liveApiKey));
		assert.strictEqual(capture.firstCall.args[0], (await deps.captureTarget())?.pid, 'only of the app the session inserts into');
		assert.deepStrictEqual(invoke.withArgs('continuous_start').firstCall.args[1].keyterms, ['Verba', 'repoTerm']);
		s.handleUtterance(utterance(0, 'eins'));
		s.handleUtterance(utterance(1, 'zwei'));
		await tick(); await tick();
		await s.toggle();
		assert.strictEqual(deps.cleanup.process.callCount, 2);
		for (const call of deps.cleanup.process.getCalls()) {
			assert.deepStrictEqual(call.args[1], { detectedLanguage: 'de', glossary: ['Verba', 'repoTerm'] });
		}
	});

	test('a project glossary that rejects or never settles starts the session with the global one (VERBA-87)', async () => {
		for (const capture of [() => Promise.reject(new Error('ipc')), () => never<null>()]) {
			const { deps, invoke } = createDeps();
			const keyterms = sinon.stub().returns({ keyterms: ['global'], fallback: null });
			const s = session({ ...deps, projectGlossary: { capture }, keyterms } as unknown as typeof deps);
			await s.toggle();
			assert.ok(s.isActive());
			sinon.assert.calledOnceWithExactly(keyterms, null);
			sinon.assert.calledOnce(invoke.withArgs('continuous_start'));
			await s.toggle();
		}
	});

	test('reports the keyterms the accepted stream carries, not those passed (VERBA-84)', async () => {
		const { deps, invoke } = createDeps();
		invoke.withArgs('continuous_start').resolves({ sessionId: 7, keytermsSent: 1 });
		const onSent = sinon.stub();
		await session({ ...deps, keyterms: () => ({ keyterms: ['a', 'b'], fallback: ['a'], onSent }) } as unknown as typeof deps).toggle();
		sinon.assert.calledOnceWithExactly(onSent, 1);
	});

	test('start resolves the key first, then opens the stream with glossary and language', async () => {
		const { deps, invoke, s } = await started();
		assert.ok(s.isActive());
		sinon.assert.calledWith(invoke, 'continuous_start', { apiKey: 'dg-key', keyterms: ['Verba:2', 'Deepgram'], fallbackKeyterms: ['Verba:2'], language: 'multi' });
		assert.ok(deps.liveApiKey.calledBefore(invoke.withArgs('continuous_start')));
		assert.ok(deps.cleanup.prepareApiKey.calledOnce, 'the cleanup key is resolved once, at start');
		sinon.assert.calledWith(deps.setDictationActive, true);
		assert.ok(deps.ui.showContinuous.calledOnce);
	});

	test('the local provider cannot stream: nothing starts', async () => {
		const { deps, invoke } = createDeps();
		deps.provider.returns('local');
		const s = session(deps);
		await s.toggle();
		assert.strictEqual(s.isActive(), false);
		sinon.assert.notCalled(invoke);
		assert.match(String(deps.notifier.warn.firstCall.args[0]), /needs Deepgram/);
	});

	test('no start while a single dictation is busy', async () => {
		const { deps, invoke } = createDeps();
		deps.dictationBusy.returns(true);
		await session(deps).toggle();
		sinon.assert.notCalled(invoke);
		sinon.assert.calledOnce(deps.notifier.warn);
	});

	test('no start with Verba itself in front (no target app)', async () => {
		const { deps, invoke } = createDeps();
		deps.captureTarget.resolves(null);
		const s = session(deps);
		await s.toggle();
		assert.strictEqual(s.isActive(), false);
		sinon.assert.neverCalledWith(invoke, 'continuous_start');
		sinon.assert.calledWith(deps.setDictationActive, false);
	});

	test('a refused Deepgram key is forgotten and reported', async () => {
		const { deps, invoke } = createDeps();
		invoke.withArgs('continuous_start').callsFake(() => Promise.reject('deepgram_unauthorized'));
		const s = session(deps);
		await s.toggle();
		assert.strictEqual(s.isActive(), false);
		sinon.assert.calledOnceWithExactly(deps.rejectApiKey, 'dg-key');
		assert.match(String(deps.notifier.error.firstCall.args[0]), /key rejected/);
	});

	test('a key prompt that never answers is bounded: the start gives up', async () => {
		const { deps, invoke } = createDeps();
		deps.liveApiKey.callsFake(() => never());
		const s = session(deps);
		await s.toggle();
		assert.strictEqual(s.isActive(), false);
		sinon.assert.neverCalledWith(invoke, 'continuous_start');
		sinon.assert.calledOnce(deps.notifier.error);
	});

	test('the cleanup gets the utterance language, but none for a mixed utterance (VERBA-79)', async () => {
		const { deps, s } = await started();
		s.handleUtterance(utterance(0, 'eins'));
		s.handleUtterance({ ...utterance(1, 'zwei two'), mixedLanguages: true });
		await s.toggle();

		assert.deepStrictEqual(deps.cleanup.process.args.map((args: unknown[]) => args[1]), [
			{ detectedLanguage: 'de' },
			{ mixedMainLanguage: 'de' },
		]);
		assert.strictEqual(deps.history.record.secondCall.args[0].detectedLanguage, 'de');
	});

	test('without a cleanup key the raw text is inserted (no prompt mid-session)', async () => {
		const { deps, pasted } = createDeps();
		deps.cleanup.prepareApiKey.rejects(new Error('no key'));
		const s = session(deps);
		await s.toggle();
		s.handleUtterance(utterance(0, 'roh'));
		await s.toggle();
		assert.deepStrictEqual(pasted, ['roh']);
		sinon.assert.notCalled(deps.cleanup.process);
		assert.strictEqual((deps.history.record.firstCall.args[0] as HistoryEntryInput).cleanupStatus, 'skipped');
	});

	test('utterances are cleaned and inserted in order, separated by a space', async () => {
		const { s, pasted } = await started();
		s.handleUtterance(utterance(0, 'eins'));
		s.handleUtterance(utterance(1, 'zwei'));
		await s.toggle();
		assert.deepStrictEqual(pasted, ['clean(eins)', ' clean(zwei)']);
	});

	test('a stalled cleanup falls back to the raw text and keeps the order', async () => {
		const { deps, s, pasted } = await started();
		deps.cleanup.process.onFirstCall().callsFake(() => never());
		s.handleUtterance(utterance(0, 'eins'));
		s.handleUtterance(utterance(1, 'zwei'));
		await s.toggle();
		assert.deepStrictEqual(pasted, ['eins', ' clean(zwei)']);
		assert.match(String(deps.notifier.warn.firstCall.args[0]), /timed out/);
	});

	test('a failing cleanup warns once per session, not per utterance', async () => {
		const { deps, s, pasted } = await started();
		deps.cleanup.process.rejects(new Error('529 overloaded'));
		s.handleUtterance(utterance(0, 'a'));
		s.handleUtterance(utterance(1, 'b'));
		await s.toggle();
		assert.deepStrictEqual(pasted, ['a', ' b']);
		sinon.assert.calledOnce(deps.notifier.warn);
	});

	test('another app in front: not pasted, every held utterance goes to the clipboard', async () => {
		const { deps, invoke, s, pasted } = await started();
		deps.targetInFront.resolves(false);
		s.handleUtterance(utterance(0, 'eins'));
		s.handleUtterance(utterance(1, 'zwei'));
		await s.toggle();
		assert.deepStrictEqual(pasted, []);
		const held = invoke.getCalls().filter((c) => c.args[0] === 'continuous_hold_text').map((c) => c.args[1]);
		assert.deepStrictEqual(held, [{ text: 'clean(eins)' }, { text: 'clean(eins) clean(zwei)' }]);
		sinon.assert.calledOnce(deps.notifier.warn);
		sinon.assert.calledWith(deps.ui.flash, HUD_MESSAGES.continuousHeld);
		assert.strictEqual((deps.history.record.firstCall.args[0] as HistoryEntryInput).delivery, 'failed');
	});

	test('when the target app is back, pasting resumes and the held list starts over', async () => {
		const { deps, invoke, s, pasted } = await started();
		deps.targetInFront.onCall(0).resolves(false); // first utterance: Verba in front
		s.handleUtterance(utterance(0, 'eins'));
		s.handleUtterance(utterance(1, 'zwei'));
		s.handleUtterance(utterance(2, 'drei'));
		deps.targetInFront.onCall(2).resolves(false); // third: another app
		await s.toggle();
		assert.deepStrictEqual(pasted, ['clean(zwei)']);
		const held = invoke.getCalls().filter((c) => c.args[0] === 'continuous_hold_text').map((c) => c.args[1]);
		assert.deepStrictEqual(held, [{ text: 'clean(eins)' }, { text: 'clean(drei)' }]);
	});

	test('Secure Input keeps no history entry', async () => {
		const { deps, s } = await started();
		deps.history.captureTarget.resolves({ ...TEXTEDIT, secureInput: true });
		s.handleUtterance(utterance(0, 'passwort'));
		await s.toggle();
		sinon.assert.notCalled(deps.history.record);
	});

	test('one history entry and the Claude tokens per utterance, the stream seconds once', async () => {
		const { deps, s } = await started();
		s.handleUtterance(utterance(0, 'eins'));
		s.handleUtterance(utterance(1, 'zwei'));
		await s.toggle();
		sinon.assert.calledTwice(deps.history.record);
		const e = deps.history.record.firstCall.args[0] as HistoryEntryInput;
		assert.strictEqual(e.rawTranscript, 'eins');
		assert.strictEqual(e.cleanedText, 'clean(eins)');
		assert.strictEqual(e.templateName, 'Default');
		assert.strictEqual(e.targetBundleId, 'com.apple.TextEdit');
		assert.strictEqual(deps.history.record.firstCall.args[1], null, 'no audio');
		assert.strictEqual(deps.cleanup.process.firstCall.args[3].target.id, 5, 'template and code context');
		sinon.assert.alwaysCalledWith(deps.targetInFront, 5);
		sinon.assert.calledWith(deps.delivery.paste, sinon.match.string, 5, { submit: false, bringToFront: false });
		sinon.assert.calledTwice(deps.costs.trackClaude);
		sinon.assert.calledOnceWithExactly(deps.costs.trackDeepgram, 12.5);
	});

	test('stop waits for utterances the summary counts that arrive late', async () => {
		const { invoke, s, pasted } = await started();
		invoke.withArgs('continuous_stop').callsFake(async () => {
			setTimeout(() => s.handleUtterance(utterance(0, 'spät')), 5);
			return summary({ utterances: 1 });
		});
		await s.toggle();
		assert.deepStrictEqual(pasted, ['clean(spät)']);
		assert.strictEqual(s.isActive(), false);
	});

	test('Esc ends the session; utterances already received are still inserted', async () => {
		const { deps, invoke, s, pasted } = await started();
		s.handleUtterance(utterance(0, 'fertig'));
		await s.cancel();
		sinon.assert.calledWith(invoke, 'continuous_cancel');
		assert.deepStrictEqual(pasted, ['clean(fertig)']);
		sinon.assert.calledWith(deps.ui.flash, HUD_MESSAGES.cancelled);
		sinon.assert.calledWith(deps.setDictationActive, false);
		assert.strictEqual(s.isActive(), false);
	});

	test('Esc during the start ends the session as soon as it runs', async () => {
		const { deps, invoke } = createDeps();
		let release!: (reply: StartReply) => void;
		invoke.withArgs('continuous_start').returns(new Promise<StartReply>((r) => { release = r; }));
		const s = session(deps);
		const starting = s.toggle();
		await tick();
		await s.cancel();
		release({ sessionId: 7, keytermsSent: 2 });
		await starting;
		sinon.assert.calledWith(invoke, 'continuous_cancel');
		assert.strictEqual(s.isActive(), false);
	});

	test('Deepgram ending the session: what was said stays, the error is reported', async () => {
		const { deps, s, pasted } = await started();
		s.handleUtterance(utterance(0, 'eins'));
		s.handleEnded(summary({ reason: 'error', error: 'connection lost', utterances: 1 }));
		await tick();
		await tick();
		assert.deepStrictEqual(pasted, ['clean(eins)']);
		assert.match(String(deps.notifier.error.firstCall.args[0]), /connection lost/);
		assert.strictEqual(s.isActive(), false);
		sinon.assert.calledWith(deps.setDictationActive, false);
	});

	test('a stop whose reply never comes ends via the bounded wait', async () => {
		const { deps, invoke, s } = await started();
		invoke.withArgs('continuous_stop').rejects(new Error('ended without a result'));
		await s.toggle();
		assert.strictEqual(s.isActive(), false);
		sinon.assert.calledOnce(deps.notifier.error);
	});

	test('utterances of another session are ignored', async () => {
		const { s, pasted } = await started();
		s.handleUtterance({ ...utterance(0, 'fremd'), sessionId: 3 });
		await s.toggle();
		assert.deepStrictEqual(pasted, []);
	});

	test('a toggle while ending does not start a new session', async () => {
		const { invoke, s } = await started();
		let release!: (v: SessionSummary) => void;
		invoke.withArgs('continuous_stop').returns(new Promise<SessionSummary>((r) => { release = r; }));
		const stopping = s.toggle();
		await s.toggle();
		release(summary());
		await stopping;
		assert.strictEqual(invoke.withArgs('continuous_start').callCount, 1);
	});

	// -- review round: stalls, lost text, isolation ------------------------------

	test('a stop reply that never comes is bounded; the native session is cancelled best effort', async () => {
		const { deps, invoke, s } = await started();
		invoke.withArgs('continuous_stop').returns(never());
		await s.toggle();
		assert.strictEqual(s.isActive(), false);
		sinon.assert.calledWith(deps.setDictationActive, false);
		sinon.assert.calledOnce(deps.notifier.error);
		assert.match(String(deps.notifier.error.firstCall.args[0]), /no reply from the session/);
		sinon.assert.calledWith(invoke, 'continuous_cancel');
	});

	test('an utterance queued while the session ends is still inserted before idle', async () => {
		const { deps, invoke, s, pasted } = await started();
		let release!: () => void;
		deps.cleanup.process.onFirstCall().callsFake(() => new Promise<string>((r) => { release = () => r('clean(eins)'); }));
		s.handleUtterance(utterance(0, 'eins'));
		invoke.withArgs('continuous_stop').callsFake(async () => {
			setTimeout(() => { s.handleUtterance(utterance(1, 'zwei')); release(); }, 5);
			return summary({ utterances: 1 }); // the second arrives anyway
		});
		await s.toggle();
		assert.deepStrictEqual(pasted, ['clean(eins)', ' clean(zwei)']);
		assert.strictEqual(s.isActive(), false);
	});

	test('a failed clipboard write never claims the text is on the clipboard', async () => {
		const { deps, invoke, s } = await started();
		deps.targetInFront.resolves(false);
		invoke.withArgs('continuous_hold_text').rejects(new Error('arboard'));
		s.handleUtterance(utterance(0, 'eins'));
		await s.toggle();
		sinon.assert.notCalled(deps.notifier.warn);
		sinon.assert.calledOnce(deps.notifier.error);
		assert.doesNotMatch(String(deps.notifier.error.firstCall.args[0]), /eins/, 'dictated text never in a banner');
		sinon.assert.neverCalledWith(deps.ui.flash, HUD_MESSAGES.continuousHeld);
		assert.strictEqual(invoke.withArgs('continuous_hold_text').callCount, 2, 'retried at the session end');
	});

	test('utterances the summary counts but that never arrive are reported', async () => {
		const { deps, invoke, s } = await started();
		invoke.withArgs('continuous_stop').callsFake(async () => summary({ utterances: 2 }));
		s.handleUtterance(utterance(0, 'eins'));
		await s.toggle();
		sinon.assert.calledOnce(deps.notifier.warn);
		assert.match(String(deps.notifier.warn.firstCall.args[0]), /1 utterance/);
	});

	test('the Accessibility onboarding never holds up the session end', async () => {
		const { deps, s, invoke } = await started();
		deps.delivery.hasAccessibility.resolves(false);
		deps.ui.showAccessibilityOnboarding.returns(never());
		s.handleUtterance(utterance(0, 'eins'));
		s.handleUtterance(utterance(1, 'zwei'));
		await s.toggle();
		assert.strictEqual(s.isActive(), false);
		sinon.assert.calledOnce(deps.ui.showAccessibilityOnboarding);
		const held = invoke.getCalls().filter((c) => c.args[0] === 'continuous_hold_text').map((c) => c.args[1]);
		assert.deepStrictEqual(held, [{ text: 'clean(eins)' }, { text: 'clean(eins) clean(zwei)' }]);
		assert.strictEqual((deps.history.record.firstCall.args[0] as HistoryEntryInput).delivery, 'shown');
	});

	test('a refused key that cannot be forgotten says so instead of the raw sentinel', async () => {
		const made = createDeps();
		made.invoke.withArgs('continuous_start').callsFake(() => Promise.reject('deepgram_unauthorized'));
		made.deps.rejectApiKey.rejects(new Error('keychain locked'));
		await session(made.deps).toggle();
		const msg = String(made.deps.notifier.error.firstCall.args[0]);
		assert.doesNotMatch(msg, /deepgram_unauthorized/);
		assert.match(msg, /keychain locked/);
	});

	test('a failing frontmost-app read is reported as such and nothing starts', async () => {
		const made = createDeps();
		made.deps.captureTarget.rejects(new Error('ipc down'));
		const s = session(made.deps);
		await s.toggle();
		sinon.assert.notCalled(made.deps.notifier.warn);
		assert.match(String(made.deps.notifier.error.firstCall.args[0]), /ipc down/);
		sinon.assert.neverCalledWith(made.invoke, 'continuous_start');
		assert.strictEqual(s.isActive(), false);
	});

	test('a clipboard write that failed mid-session succeeds at the end and says so', async () => {
		const { deps, invoke, s } = await started();
		deps.targetInFront.resolves(false);
		invoke.withArgs('continuous_hold_text').onFirstCall().rejects(new Error('busy'));
		s.handleUtterance(utterance(0, 'eins'));
		await s.toggle();
		sinon.assert.calledOnce(deps.notifier.error);
		sinon.assert.calledOnce(deps.notifier.warn);
		sinon.assert.calledWith(deps.ui.flash, HUD_MESSAGES.continuousHeld);
		assert.deepStrictEqual(invoke.withArgs('continuous_hold_text').secondCall.args[1], { text: 'clean(eins)' });
	});

	test('a Verba window that came to the front at paste time: the text is held, not lost (VERBA-10)', async () => {
		const { deps, invoke, s } = await started();
		deps.delivery.paste.onFirstCall().resolves('target-lost');
		s.handleUtterance(utterance(0, 'eins'));
		await s.toggle();
		const held = invoke.getCalls().filter((c) => c.args[0] === 'continuous_hold_text').map((c) => c.args[1]);
		assert.deepStrictEqual(held, [{ text: 'clean(eins)' }]);
		assert.strictEqual((deps.history.record.firstCall.args[0] as HistoryEntryInput).delivery, 'failed');
	});

	test('text blocked by Secure Input never joins the held text', async () => {
		const { deps, invoke, s } = await started();
		deps.targetInFront.onCall(0).resolves(false); // first: another app → held
		deps.delivery.paste.onFirstCall().resolves('secure-input'); // second: password field
		deps.targetInFront.onCall(2).resolves(false); // third: another app again
		s.handleUtterance(utterance(0, 'eins'));
		s.handleUtterance(utterance(1, 'geheim'));
		s.handleUtterance(utterance(2, 'drei'));
		await s.toggle();
		const held = invoke.getCalls().filter((c) => c.args[0] === 'continuous_hold_text').map((c) => c.args[1]);
		assert.deepStrictEqual(held, [{ text: 'clean(eins)' }, { text: 'clean(drei)' }]);
		for (const c of [...deps.notifier.warn.getCalls(), ...deps.notifier.error.getCalls()]) {
			assert.doesNotMatch(String(c.args[0]), /geheim/);
		}
	});

	test('a focus-lost flag left by an earlier dictation is dropped before the start checks it', async () => {
		const made = createDeps();
		let stale = true;
		const keyPromptFocusLost = sinon.stub().callsFake(async () => { const v = stale; stale = false; return v; });
		const s = session({ ...made.deps, keyPromptFocusLost } as typeof made.deps);
		await s.toggle();
		sinon.assert.calledWith(made.invoke, 'continuous_start');
		sinon.assert.notCalled(made.deps.notifier.warn);
		assert.strictEqual(s.isActive(), true);
	});

	test('a key prompt in this start that lost focus still aborts it', async () => {
		const made = createDeps();
		const keyPromptFocusLost = sinon.stub();
		keyPromptFocusLost.onFirstCall().resolves(false); // nothing stale
		keyPromptFocusLost.onSecondCall().resolves(true); // the prompt of this start
		const s = session({ ...made.deps, keyPromptFocusLost } as typeof made.deps);
		await s.toggle();
		sinon.assert.neverCalledWith(made.invoke, 'continuous_start');
		assert.strictEqual(s.isActive(), false);
	});
});

function preview(index: number, text: string, sessionId = 7): PreviewEvent {
	return { sessionId, index, text };
}

/** Until `cond` holds (bounded): lets queued utterances run without ending the session. */
async function until(cond: () => boolean): Promise<void> {
	for (let i = 0; i < 100 && !cond(); i++) { await tick(); }
	assert.ok(cond(), 'condition never held');
}

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

suite('ContinuousSession live preview (VERBA-71)', () => {
	useUiLanguage('en');

	test('the utterance in progress is shown in the HUD, shortened to its last words', async () => {
		const { deps, s } = await started();
		s.handlePreview(preview(0, 'eins zwei drei vier fünf sechs sieben acht neun zehn elf'));
		sinon.assert.calledOnce(deps.ui.showPreview);
		const shown = String(deps.ui.showPreview.firstCall.args[0]);
		assert.ok(shown.startsWith('…') && shown.endsWith('zehn elf'), shown);
		await s.toggle();
	});

	test('updates are throttled; the newest text is shown at the end of the interval', async () => {
		const { deps, s } = await started();
		s.handlePreview(preview(0, 'Hallo'));
		s.handlePreview(preview(0, 'Hallo Wel'));
		s.handlePreview(preview(0, 'Hallo Welt'));
		sinon.assert.calledOnce(deps.ui.showPreview);
		await wait(80);
		sinon.assert.calledTwice(deps.ui.showPreview);
		sinon.assert.calledWith(deps.ui.showPreview.secondCall, 'Hallo Welt');
		await s.toggle();
	});

	test('no preview before the session runs, or of another session', async () => {
		const { deps } = createDeps();
		const s = session(deps);
		s.handlePreview(preview(0, 'zu früh'));
		await s.toggle();
		s.handlePreview(preview(0, 'fremd', 8));
		sinon.assert.notCalled(deps.ui.showPreview);
		await s.toggle();
	});

	test('Esc drops the preview: a throttled text never comes back after it', async () => {
		const { deps, s } = await started();
		s.handlePreview(preview(0, 'geheim'));
		s.handlePreview(preview(0, 'geheim und mehr'));
		await s.cancel();
		s.handlePreview(preview(0, 'noch mehr'));
		await wait(80);
		sinon.assert.calledOnceWithExactly(deps.ui.showPreview, 'geheim');
		sinon.assert.calledWith(deps.ui.flash, HUD_MESSAGES.cancelled);
	});

	test('Esc takes a shown preview down at once, before the session has ended', async () => {
		const { deps, invoke, s } = await started();
		let reply: (v: SessionSummary) => void = () => {};
		invoke.withArgs('continuous_cancel').callsFake(() => new Promise<SessionSummary>((r) => { reply = r; }));
		s.handlePreview(preview(0, 'verwerfen'));
		const cancelling = s.cancel();
		sinon.assert.calledOnce(deps.ui.clearPreview);
		sinon.assert.notCalled(deps.ui.flash);
		reply(summary({ reason: 'cancelled' }));
		await cancelling;
	});

	test('a session ended by Deepgram takes the shown preview down', async () => {
		const { deps, s } = await started();
		s.handlePreview(preview(0, 'weg'));
		s.handleEnded(summary({ reason: 'error', error: 'closed' }));
		sinon.assert.calledOnce(deps.ui.clearPreview);
		await until(() => !s.isActive());
	});

	test('stop without a shown preview leaves the HUD to the end message', async () => {
		const { deps, s } = await started();
		await s.toggle();
		sinon.assert.notCalled(deps.ui.clearPreview);
	});

	test('nothing is shown while the session ends', async () => {
		const { deps, invoke, s } = await started();
		let reply: (v: SessionSummary) => void = () => {};
		invoke.withArgs('continuous_stop').callsFake(() => new Promise<SessionSummary>((r) => { reply = r; }));
		const stopping = s.toggle();
		s.handlePreview(preview(0, 'beim Stoppen'));
		reply(summary());
		await stopping;
		sinon.assert.notCalled(deps.ui.showPreview);
	});

	test('the preview goes once its utterance is inserted; a newer one stays', async () => {
		const { deps, s, pasted } = await started();
		s.handlePreview(preview(0, 'eins'));
		await wait(60);
		s.handlePreview(preview(1, 'zwei'));
		s.handleUtterance(utterance(0, 'eins'));
		await until(() => pasted.length === 1);
		sinon.assert.notCalled(deps.ui.clearPreview);
		s.handleUtterance(utterance(1, 'zwei'));
		await until(() => pasted.length === 2);
		sinon.assert.calledOnce(deps.ui.clearPreview);
		await s.toggle();
	});

	test('the preview of an inserted utterance is not shown again', async () => {
		const { deps, s, pasted } = await started();
		s.handlePreview(preview(0, 'eins'));
		s.handleUtterance(utterance(0, 'eins'));
		await until(() => pasted.length === 1);
		sinon.assert.calledOnce(deps.ui.clearPreview);
		deps.ui.showPreview.resetHistory();
		await wait(60);
		s.handlePreview(preview(0, 'eins (spät)'));
		await wait(60);
		sinon.assert.notCalled(deps.ui.showPreview);
		await s.toggle();
	});

	test('a pending preview of an utterance placed meanwhile is dropped', async () => {
		const { deps, s, pasted } = await started();
		s.handlePreview(preview(0, 'eins'));
		s.handlePreview(preview(0, 'eins zwei'));
		s.handleUtterance(utterance(0, 'eins zwei'));
		await until(() => pasted.length === 1);
		await wait(60);
		sinon.assert.calledOnceWithExactly(deps.ui.showPreview, 'eins');
		await s.toggle();
	});

	test('an empty preview (Secure Input) takes the shown one down', async () => {
		const { deps, s } = await started();
		s.handlePreview(preview(0, ''));
		sinon.assert.notCalled(deps.ui.clearPreview);
		s.handlePreview(preview(0, 'Hallo'));
		s.handlePreview(preview(0, 'Hallo du'));
		s.handlePreview(preview(0, ''));
		await wait(60);
		sinon.assert.calledOnce(deps.ui.clearPreview);
		sinon.assert.calledOnceWithExactly(deps.ui.showPreview, 'Hallo');
		await s.toggle();
	});

	test('switched off by config: nothing shown, a shown preview goes', async () => {
		const { deps, s } = await started();
		s.handlePreview(preview(0, 'Hallo'));
		deps.livePreview.returns(false);
		s.handlePreview(preview(0, 'Hallo Welt'));
		await wait(60);
		sinon.assert.calledOnceWithExactly(deps.ui.showPreview, 'Hallo');
		sinon.assert.calledOnce(deps.ui.clearPreview);
		await s.toggle();
	});
});
