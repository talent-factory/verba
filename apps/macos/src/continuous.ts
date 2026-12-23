import { cleanupLanguageContext } from '@verba/core';
import { deliver, type DeliveryPorts } from './delivery';
import type { StartTarget } from './startTarget';
import type { CleanupMeta, ControllerDeps, CostPort, InvokeFn } from './controller';
import type { CleanupStatus, HistoryDelivery, HistoryEntryInput, TargetApp } from './history/historyEntry';
import { HUD_MESSAGES, type HudMessage } from './visualization/messagePresentation';
import type { KeytermsSent } from './keytermNotice';
import { PreviewThrottle, previewTail } from './visualization/livePreview';
import { t } from './i18n';

/** Same value as `DEEPGRAM_UNAUTHORIZED` in `streaming.rs` / `transcribe.rs` (a Rust test checks it). */
const UNAUTHORIZED_SENTINEL = 'deepgram_unauthorized';

/** `continuous:utterance` from `streaming.rs`. */
export interface UtteranceEvent {
	sessionId: number;
	index: number;
	text: string;
	detectedLanguage?: string;
	/** The utterance mixes languages (VERBA-79). */
	mixedLanguages?: true;
}

/**
 * `continuous:preview` from `streaming.rs` (VERBA-71): the utterance `index`
 * as heard so far. Empty `text` = take the preview down (Secure Input).
 */
export interface PreviewEvent {
	sessionId: number;
	index: number;
	text: string;
}

/** `continuous:ended` from `streaming.rs`, also the reply of stop/cancel. */
export interface SessionSummary {
	sessionId: number;
	reason: 'stopped' | 'cancelled' | 'error';
	error?: string;
	/** Seconds streamed to Deepgram (what the live API bills). */
	audioSec: number;
	/** Number of `continuous:utterance` events of the session. */
	utterances: number;
}

/** Reply of `continuous_start` (`Started` in `streaming.rs`). */
export interface StartReply {
	sessionId: number;
	keytermsSent: number;
}

/** HUD and tray while a session runs (implemented in `wiring.ts`). */
export interface ContinuousUi {
	/** HUD/tray show the running session and how it ends. */
	showContinuous(): void;
	/** A short HUD message; afterwards the HUD returns to the session or hides. */
	flash(message: HudMessage): void;
	/** Only the HUD: the utterance in progress (already shortened), VERBA-71. */
	showPreview(text: string): void;
	/** Only the HUD: back from a preview to the running session (not over a message). */
	clearPreview(): void;
	/** HUD hidden, tray idle. */
	setIdle(): void;
	showAccessibilityOnboarding(onOpenSettings: () => Promise<void>): Promise<void>;
}

/** Everything a session needs from the host; `wiring.ts` builds the real set. */
export interface ContinuousDeps {
	invoke: InvokeFn;
	/** `transcription.provider`, read at start: only `deepgram` can stream. */
	provider(): string;
	/** The Deepgram key; may ask for it (Keychain dialog, key prompt). */
	liveApiKey(signal: AbortSignal): Promise<string>;
	/** Deepgram refused this key: forget it (unless replaced meanwhile); returns the message to show. */
	rejectApiKey(usedKey: string): Promise<string>;
	/**
	 * Glossary terms, already truncated for Deepgram's `keyterm`, and the
	 * shorter list the handshake is retried with once if Deepgram rejects them
	 * as over its limit (VERBA-82; `null` = no retry). `glossary`: the session's
	 * list from {@link projectGlossary}, `null` = the global one.
	 */
	keyterms(glossary: string[] | null): {
		keyterms: string[];
		fallback: string[] | null;
		/** Told how many of them the accepted stream carries (VERBA-84). */
		onSent?: KeytermsSent;
	};
	/**
	 * See {@link ControllerDeps.projectGlossary} (VERBA-87). Read once at start,
	 * from the target app: its keyterms are fixed with the stream's URL.
	 */
	projectGlossary?: ControllerDeps['projectGlossary'];
	/** Deepgram `language` (`multi` or a code). */
	language(): string;
	/** The same cleanup as a single dictation, so the provider choice applies here too. */
	cleanup: ControllerDeps['cleanup'];
	delivery: DeliveryPorts;
	/** See {@link ControllerDeps.captureTarget}: read once, when the session starts. */
	captureTarget(): Promise<StartTarget | null>;
	/** Whether that target (app and window) is in front right now. */
	targetInFront(id: number): Promise<boolean>;
	history?: ControllerDeps['history'];
	costs?: CostPort;
	notifier: ControllerDeps['notifier'];
	ui: ContinuousUi;
	/** Run-loop heartbeat (`heartbeat.rs`), on for the whole session. */
	setDictationActive?(active: boolean): void;
	/** `continuous.livePreview` (VERBA-71), read per preview so a config change applies live. */
	livePreview?(): boolean;
	/** A single-shot dictation is recording or in flight: no session may start. */
	dictationBusy(): boolean;
	/** See {@link ControllerDeps.captureKeyPromptTarget}. */
	captureKeyPromptTarget?(): Promise<void>;
	/** See {@link ControllerDeps.keyPromptFocusLost}. */
	keyPromptFocusLost?(): Promise<boolean>;
	cleanupTimeoutMs?: number;
	keyPrepTimeoutMs?: number;
	/** Bound of each history / target-app / pid read. */
	ioTimeoutMs?: number;
	/** How long to wait for the session's end after stop/cancel. */
	endTimeoutMs?: number;
	/** How long to wait for utterance events the summary counts but that have not arrived. */
	utteranceWaitMs?: number;
	/** Minimum gap between two HUD previews (VERBA-71). */
	previewIntervalMs?: number;
}

type Phase = 'idle' | 'starting' | 'running' | 'ending';

const DEFAULT_CLEANUP_TIMEOUT_MS = 30_000;
const DEFAULT_KEY_PREP_TIMEOUT_MS = 120_000;
const DEFAULT_IO_TIMEOUT_MS = 2000;
/** Rust answers stop/cancel within 12 s (`COMMAND_TIMEOUT`); a little more here. */
const DEFAULT_END_TIMEOUT_MS = 15_000;
const DEFAULT_UTTERANCE_WAIT_MS = 2000;

/**
 * A continuous dictation (VERBA-65) on top of `streaming.rs`: Deepgram's live
 * API segments the speech, every finished utterance is cleaned up and inserted
 * like a single dictation.
 *
 * - **Order:** utterances are processed one after another, in the order they
 *   arrive (cleanup, then delivery). Each cleanup is bounded; on a timeout or
 *   error the raw text is inserted, as for a single dictation.
 * - **Target:** the app and window in front at start (VERBA-97). When an
 *   utterance is ready and anything else is in front, Verba does not bring the
 *   target back as a single dictation does (it would do so again and again): the text (with all
 *   other utterances held back since) goes to the clipboard and the HUD says so.
 * - **Stop** inserts everything said; **Esc** drops only the utterance still in
 *   progress (Rust), utterances already received are still inserted.
 * - **Live preview** (VERBA-71): while the session runs, the HUD shows the
 *   utterance in progress (throttled, last words only) until that utterance
 *   is placed; never while starting or ending, so Esc takes it down too.
 * - **History** gets one entry per utterance (never under Secure Input),
 *   **costs** the Claude tokens per utterance and the streamed seconds once.
 *
 * Kept free of `@tauri-apps/api` for testability; `main.ts` feeds it the
 * hotkey, tray, Esc and the `continuous:*` events.
 */
export class ContinuousSession {
	private phase: Phase = 'idle';
	/** The current session's state; work of an earlier session keeps its own object. */
	private run: Run = newRun();
	/** Stop/Esc arrived while the session was still starting. */
	private pendingEnd: 'stop' | 'cancel' | null = null;
	/** Events that arrived before `continuous_start` returned the session id. */
	private early: { utterances: UtteranceEvent[]; ended: SessionSummary[] } = { utterances: [], ended: [] };
	private endWaiter: ((s: SessionSummary) => void) | null = null;
	private utteranceWaiters: Array<() => void> = [];
	private readonly preview: PreviewThrottle<{ run: Run; index: number; text: string }>;
	private readonly cleanupTimeoutMs: number;
	private readonly keyPrepTimeoutMs: number;
	private readonly ioTimeoutMs: number;
	private readonly endTimeoutMs: number;
	private readonly utteranceWaitMs: number;

	constructor(private readonly deps: ContinuousDeps) {
		this.cleanupTimeoutMs = deps.cleanupTimeoutMs ?? DEFAULT_CLEANUP_TIMEOUT_MS;
		this.keyPrepTimeoutMs = deps.keyPrepTimeoutMs ?? DEFAULT_KEY_PREP_TIMEOUT_MS;
		this.ioTimeoutMs = deps.ioTimeoutMs ?? DEFAULT_IO_TIMEOUT_MS;
		this.endTimeoutMs = deps.endTimeoutMs ?? DEFAULT_END_TIMEOUT_MS;
		this.utteranceWaitMs = deps.utteranceWaitMs ?? DEFAULT_UTTERANCE_WAIT_MS;
		this.preview = new PreviewThrottle((p) => this.showPreview(p.run, p.index, p.text), deps.previewIntervalMs);
	}

	/** A session is starting, running or ending: the single-shot inputs are ignored. */
	isActive(): boolean {
		return this.phase !== 'idle';
	}

	/** Hotkey / tray: starts a session, or stops the running one. */
	async toggle(): Promise<void> {
		switch (this.phase) {
			case 'idle': return this.start();
			case 'starting': this.pendingEnd ??= 'stop'; return;
			case 'running': return this.end('stop');
			case 'ending': return;
		}
	}

	/** Esc: ends the session and drops the utterance in progress. */
	async cancel(): Promise<void> {
		if (this.phase === 'starting') { this.pendingEnd = 'cancel'; return; }
		if (this.phase === 'running') { await this.end('cancel'); }
	}

	/** `continuous:utterance`. */
	handleUtterance(e: UtteranceEvent): void {
		const run = this.run;
		if (this.phase === 'starting' && run.id === null) { this.early.utterances.push(e); return; }
		if (run.id === null || e.sessionId !== run.id) {
			if (run.id === null && this.phase === 'idle') {
				console.warn(`[Verba] continuous: utterance ${e.index} of session ${e.sessionId} arrived after its end`);
			}
			return;
		}
		run.received++;
		run.queue = run.queue
			.then(() => this.processUtterance(run, e))
			.catch((err: unknown) => {
				console.warn(`[Verba] continuous: utterance ${e.index} failed: ${errText(err)}`);
				this.deps.notifier.error(t('notify.deliveryFailed', { error: errText(err) }));
			});
		const waiters = this.utteranceWaiters;
		this.utteranceWaiters = [];
		for (const w of waiters) { w(); }
	}

	/** `continuous:preview`: only while the session runs, and only for an utterance not yet placed. */
	handlePreview(e: PreviewEvent): void {
		const run = this.run;
		if (this.phase !== 'running' || run.id === null || e.sessionId !== run.id || e.index < run.placed) { return; }
		if (e.text.trim() === '' || !(this.deps.livePreview?.() ?? true)) {
			this.preview.cancel();
			this.dropPreview(run, Infinity);
			return;
		}
		this.preview.push({ run, index: e.index, text: e.text });
	}

	private showPreview(run: Run, index: number, text: string): void {
		// A throttled value may come due after the session left `running` or the utterance was placed.
		if (run !== this.run || this.phase !== 'running' || index < run.placed) { return; }
		run.previewIndex = index;
		this.deps.ui.showPreview(previewTail(text));
	}

	/**
	 * Session ends (Esc, stop, network): no pending preview comes due, and a
	 * shown one goes at once — not only when the queue has drained.
	 */
	private takeDownPreview(): void {
		this.preview.cancel();
		const run = this.run;
		if (run.previewIndex === null) { return; }
		run.previewIndex = null;
		this.deps.ui.clearPreview();
	}

	/** Takes the shown preview down if it belongs to an utterance up to `upTo`. */
	private dropPreview(run: Run, upTo: number): void {
		if (run.previewIndex === null || run.previewIndex > upTo) { return; }
		run.previewIndex = null;
		if (run === this.run && this.phase === 'running') { this.deps.ui.clearPreview(); }
	}

	/** `continuous:ended`: the reply to stop/cancel, or Deepgram/the network ended it. */
	handleEnded(s: SessionSummary): void {
		if (this.phase === 'starting' && this.run.id === null) { this.early.ended.push(s); return; }
		if (this.run.id === null || s.sessionId !== this.run.id) { return; }
		if (this.endWaiter) {
			this.endWaiter(s);
		} else if (this.phase === 'running') {
			void this.finish(s, null);
		}
	}

	private async start(): Promise<void> {
		if (this.deps.dictationBusy()) {
			this.deps.notifier.warn(t('notify.continuousBusy'));
			return;
		}
		const provider = this.deps.provider();
		if (provider === 'local') {
			this.deps.notifier.warn(t('notify.continuousLocal'));
			return;
		}
		if (provider !== 'deepgram') {
			// As for a single dictation (TranscriptionSwitch): nothing is sent.
			this.deps.notifier.error(t('notify.continuousFailed', { error: t('error.providerInvalid', { value: provider }) }));
			return;
		}
		this.phase = 'starting';
		this.reset();
		const run = this.run;
		let apiKey: string | undefined;
		this.deps.setDictationActive?.(true);
		try {
			// Drop a focus-lost flag left by an earlier flow that failed before its
			// delivery (as the controller does); only a prompt of this start counts.
			await this.deps.keyPromptFocusLost?.().catch(() => false);
			// Verba in front (`null`) has no app to insert into; a failed read is
			// reported as such (catch below), not as "Verba in front".
			const target = await withTimeout(this.deps.captureTarget(), this.ioTimeoutMs, 'reading the frontmost app');
			if (target === null) {
				this.deps.notifier.warn(t('notify.continuousNoTarget'));
				this.abortStart();
				return;
			}
			run.target = target;
			// Before any key prompt, while the target app is still in front.
			const glossaryRead = this.readProjectGlossary(target.pid);
			// A key prompt below hands focus back to this app (VERBA-40/41).
			await this.deps.captureKeyPromptTarget?.().catch((err: unknown) => {
				console.warn(`[Verba] continuous: could not capture the key-prompt target app: ${errText(err)}`);
			});
			apiKey = await this.withKeyPrep((signal) => this.deps.liveApiKey(signal));
			// The cleanup key now, not per utterance: no key prompt mid-session.
			const prepareCleanup = this.deps.cleanup.prepareApiKey;
			if (prepareCleanup) {
				try {
					await this.withKeyPrep((signal) => prepareCleanup.call(this.deps.cleanup, signal));
				} catch (err) {
					run.cleanupReady = false;
					this.deps.notifier.warn(t('notify.cleanupSkipped', { error: errText(err) }));
				}
			}
			if (await this.deps.keyPromptFocusLost?.()) {
				this.deps.notifier.warn(t('notify.continuousFocusLost'));
				this.abortStart();
				return;
			}
			run.glossary = await glossaryRead;
			const { keyterms, fallback, onSent } = this.deps.keyterms(run.glossary);
			const { sessionId, keytermsSent } = await this.deps.invoke<StartReply>('continuous_start', {
				apiKey,
				keyterms,
				fallbackKeyterms: fallback,
				language: this.deps.language(),
			});
			run.id = sessionId;
			this.phase = 'running';
			this.deps.ui.showContinuous();
			this.deps.notifier.info(t('notify.continuousStarted'));
			onSent?.(keytermsSent);
			const early = this.early;
			this.early = { utterances: [], ended: [] };
			for (const u of early.utterances) { this.handleUtterance(u); }
			for (const s of early.ended) { this.handleEnded(s); }
			const pending = this.pendingEnd;
			this.pendingEnd = null;
			if (pending && this.phase === 'running') { await this.end(pending); }
		} catch (err) {
			let message = errText(err);
			if (message === UNAUTHORIZED_SENTINEL && apiKey !== undefined) {
				message = await this.deps.rejectApiKey(apiKey).catch((e: unknown) => {
					console.warn(`[Verba] continuous: could not forget the refused Deepgram key: ${errText(e)}`);
					return t('error.keychainDelete', { error: errText(e) });
				});
			}
			this.deps.notifier.error(t('notify.continuousFailed', { error: message }));
			this.abortStart();
		}
	}

	private reset(): void {
		this.run = newRun();
		this.pendingEnd = null;
		this.early = { utterances: [], ended: [] };
	}

	private abortStart(): void {
		this.phase = 'idle';
		this.pendingEnd = null;
		this.deps.setDictationActive?.(false);
		this.deps.ui.setIdle();
	}

	private async end(kind: 'stop' | 'cancel'): Promise<void> {
		this.phase = 'ending';
		this.takeDownPreview();
		const ended = new Promise<SessionSummary>((resolve) => { this.endWaiter = resolve; });
		let summary: SessionSummary | null = null;
		try {
			// Bounded: a reply that never comes must not keep the session (and
			// with it every dictation input) in `ending`.
			summary = await withTimeout(
				Promise.resolve(this.deps.invoke<SessionSummary>(kind === 'stop' ? 'continuous_stop' : 'continuous_cancel')),
				this.endTimeoutMs,
				`continuous ${kind}`,
			);
		} catch (err) {
			// E.g. the session ended on its own just now: its `continuous:ended` tells.
			console.warn(`[Verba] continuous: ${kind} failed: ${errText(err)}`);
			summary = await withTimeout(ended, this.endTimeoutMs, 'waiting for the session end').catch(() => null);
		}
		if (!summary) {
			// Best effort: an orphaned native session would hold the microphone.
			Promise.resolve(this.deps.invoke('continuous_cancel')).catch((err: unknown) => {
				console.warn(`[Verba] continuous: cancel after a missing reply failed: ${errText(err)}`);
			});
		}
		await this.finish(summary, kind);
	}

	/** Lets the queued utterances finish, books the stream cost, returns to idle. */
	private async finish(summary: SessionSummary | null, kind: 'stop' | 'cancel' | null): Promise<void> {
		this.takeDownPreview();
		this.phase = 'ending';
		this.endWaiter = null;
		const run = this.run;
		if (summary) { await this.waitForUtterances(run, summary.utterances); }
		// Also what was queued while waiting (a late event extends the chain).
		let drained: Promise<void>;
		do {
			drained = run.queue;
			await drained;
		} while (drained !== run.queue);
		// A clipboard write that failed mid-session gets one more try.
		if (run.held.length > 0 && !run.heldOnClipboard && await this.writeHeld(run)) {
			this.deps.notifier.warn(t('notify.continuousHeld'));
		}
		if (summary && summary.audioSec > 0) {
			try {
				this.deps.costs?.trackDeepgram(summary.audioSec);
			} catch (err) {
				console.warn(`[Verba] continuous: could not record the Deepgram cost: ${errText(err)}`);
			}
		}
		if (summary?.reason === 'error') {
			this.deps.notifier.error(t('notify.continuousError', { error: summary.error ?? '?' }));
		} else if (!summary) {
			this.deps.notifier.error(t('notify.continuousError', { error: t('error.continuousNoReply') }));
		} else {
			this.deps.notifier.info(t('notify.continuousEnded', { count: run.received }));
		}
		if (summary && run.received < summary.utterances) {
			this.deps.notifier.warn(t('notify.continuousLost', { count: summary.utterances - run.received }));
		}
		this.phase = 'idle';
		run.id = null;
		this.deps.setDictationActive?.(false);
		if (run.heldOnClipboard) {
			this.deps.ui.flash(HUD_MESSAGES.continuousHeld);
		} else if (kind === 'cancel') {
			this.deps.ui.flash(HUD_MESSAGES.cancelled);
		} else if (summary?.reason === 'error' || !summary) {
			this.deps.ui.flash(HUD_MESSAGES.deliveryFailed);
		} else {
			this.deps.ui.setIdle();
		}
	}

	/** Bounded: until `n` utterances of this session have arrived. */
	private async waitForUtterances(run: Run, n: number): Promise<void> {
		const deadline = Date.now() + this.utteranceWaitMs;
		while (run.received < n) {
			const left = deadline - Date.now();
			if (left <= 0) {
				console.warn(`[Verba] continuous: ${n - run.received} utterance(s) never arrived`);
				return;
			}
			await new Promise<void>((resolve) => {
				const timer = setTimeout(resolve, left);
				this.utteranceWaiters.push(() => { clearTimeout(timer); resolve(); });
			});
		}
	}

	private async processUtterance(run: Run, e: UtteranceEvent): Promise<void> {
		const raw = e.text;
		let text = raw;
		let status: CleanupStatus = run.cleanupReady ? 'cleaned' : 'skipped';
		const meta: CleanupMeta = { target: run.target };
		if (run.cleanupReady) {
			try {
				text = await withAbortTimeout(
					(signal) => this.deps.cleanup.process(raw, { ...cleanupLanguageContext(e), ...(run.glossary && { glossary: run.glossary }) }, signal, meta),
					this.cleanupTimeoutMs,
				);
			} catch (err) {
				status = 'raw-fallback';
				// Once per session: a stalled Claude would otherwise warn on every utterance.
				if (!run.cleanupWarned) {
					run.cleanupWarned = true;
					this.deps.notifier.warn(err instanceof TimeoutError
						? t('notify.cleanupTimeout', { ms: this.cleanupTimeoutMs })
						: t('notify.cleanupSkipped', { error: errText(err) }));
				}
			}
		}
		this.trackClaudeCost(meta);
		const now = await this.readTarget();
		const delivery = await this.place(run, text);
		// The preview of this utterance has served (VERBA-71); a newer one stays.
		run.placed = Math.max(run.placed, e.index + 1);
		this.dropPreview(run, e.index);
		// Secure Input (now or at the paste) often means a password field: no entry.
		if (delivery !== null && now !== null && !now.secureInput) {
			await this.record({
				createdAt: Date.now(),
				rawTranscript: raw,
				cleanedText: text,
				templateName: status === 'cleaned' ? meta.templateName ?? null : null,
				cleanupStatus: status,
				delivery,
				intent: 'insert',
				targetBundleId: run.target?.bundleId ?? null,
				targetAppName: run.target?.name ?? null,
				detectedLanguage: e.detectedLanguage ?? null,
			});
		}
	}

	/**
	 * Inserts into the target app, or holds the text on the clipboard. Returns
	 * the history outcome, `null` when Secure Input blocked the paste.
	 */
	private async place(run: Run, text: string): Promise<HistoryDelivery | null> {
		const target = run.target;
		const inFront = target !== null && await withTimeout(this.deps.targetInFront(target.id), this.ioTimeoutMs, 'checking the target').catch((err: unknown) => {
			console.warn(`[Verba] continuous: ${errText(err)} — holding the text`);
			return false;
		});
		if (!inFront) {
			await this.hold(run, text);
			return 'failed';
		}
		const separated = run.inserted > 0 ? ` ${text}` : text;
		try {
			const outcome = await deliver(separated, 'insert', target, this.deps.delivery, false);
			switch (outcome) {
				case 'pasted':
				case 'pasted-no-submit':
				case 'not-submitted':
				case 'herdr':
					run.inserted++;
					run.held = [];
					run.heldOnClipboard = false;
					return outcome === 'herdr' ? 'herdr' : outcome === 'not-submitted' ? 'not-submitted' : 'pasted';
				case 'secure-input':
					// Probably a password field: this text never joins the held list
					// (it would be pasted into the next app or shown in a banner), and
					// the paste already replaced what the list had put on the clipboard.
					run.held = [];
					run.heldOnClipboard = false;
					this.deps.notifier.warn(t('notify.secureInput'));
					return null;
				case 'needs-accessibility':
					await this.hold(run, text);
					if (!run.accessibilityShown) {
						run.accessibilityShown = true;
						// Not awaited: the window stays until dismissed, and the queue (and
						// with it the end of the session) must not wait for that.
						this.deps.ui.showAccessibilityOnboarding(() => this.deps.invoke('open_accessibility_settings'))
							.catch((err: unknown) => console.warn(`[Verba] continuous: onboarding failed: ${errText(err)}`));
					}
					return 'shown';
				case 'focus-changed':
				case 'target-lost': // switched away right before the paste
					await this.hold(run, text);
					return 'failed';
			}
		} catch (err) {
			this.deps.notifier.error(t('notify.deliveryFailed', { error: errText(err) }));
			await this.hold(run, text);
			return 'failed';
		}
	}

	/** Puts every utterance not inserted since the last insert on the clipboard. */
	private async hold(run: Run, text: string): Promise<void> {
		run.held.push(text);
		if (!(await this.writeHeld(run))) {
			// Never claim "on the clipboard" when it is not. The text stays in the
			// held list: the next hold and the session end write it again.
			this.deps.notifier.error(t('notify.continuousHoldFailed'));
			return;
		}
		if (!run.heldWarned) {
			run.heldWarned = true;
			this.deps.notifier.warn(t('notify.continuousHeld'));
		}
		if (this.phase === 'running' && run === this.run) { this.deps.ui.flash(HUD_MESSAGES.continuousHeld); }
	}

	/** Writes every held utterance to the clipboard; `false` if that failed. */
	private async writeHeld(run: Run): Promise<boolean> {
		try {
			await withTimeout(
				Promise.resolve(this.deps.invoke('continuous_hold_text', { text: run.held.join(' ') })),
				this.ioTimeoutMs,
				'writing the clipboard',
			);
			run.heldOnClipboard = true;
		} catch (err) {
			console.warn(`[Verba] continuous: ${errText(err)}`);
			run.heldOnClipboard = false;
		}
		return run.heldOnClipboard;
	}

	/** The session's merged glossary; `null` (= global only) without one, on failure or stall. Never rejects. */
	private async readProjectGlossary(targetPid: number): Promise<string[] | null> {
		const port = this.deps.projectGlossary;
		if (!port) { return null; }
		try {
			return await withTimeout(port.capture(targetPid), this.ioTimeoutMs, 'reading the project glossary');
		} catch (err) {
			console.warn(`[Verba] continuous: ${errText(err)}`);
			return null;
		}
	}

	private async readTarget(): Promise<TargetApp | null> {
		const history = this.deps.history;
		if (!history) { return null; }
		try {
			return await withTimeout(history.captureTarget(), this.ioTimeoutMs, 'reading the target app');
		} catch (err) {
			console.warn(`[Verba] continuous: ${errText(err)}`);
			return null;
		}
	}

	private async record(entry: HistoryEntryInput): Promise<void> {
		try {
			await withTimeout(this.deps.history!.record(entry, null), this.ioTimeoutMs, 'saving the history entry');
		} catch (err) {
			console.warn(`[Verba] continuous: history: ${errText(err)}`);
		}
	}

	/** Same contract as the controller: a cleanup finishing later books its own tokens. */
	private trackClaudeCost(meta: CleanupMeta): void {
		const usage = meta.usage;
		meta.usage = undefined;
		meta.settled = true;
		if (!usage) { return; }
		try {
			this.deps.costs?.trackClaude(usage.inputTokens, usage.outputTokens);
		} catch (err) {
			console.warn(`[Verba] continuous: could not record the Claude cost: ${errText(err)}`);
		}
	}

	/** Key preparation, bounded; the signal aborts an open key prompt on timeout. */
	private withKeyPrep<T>(prepare: (signal: AbortSignal) => Promise<T>): Promise<T> {
		return withAbortTimeout(prepare, this.keyPrepTimeoutMs);
	}
}

/** State of one session. Queued work keeps a reference to its own run. */
interface Run {
	id: number | null;
	target: StartTarget | null;
	/** Global glossary merged with the target repo's (VERBA-87); `null` = global only. */
	glossary: string[] | null;
	cleanupReady: boolean;
	cleanupWarned: boolean;
	accessibilityShown: boolean;
	heldWarned: boolean;
	/** Processing chain: one utterance after another. */
	queue: Promise<void>;
	received: number;
	inserted: number;
	/** Utterances on the clipboard instead of inserted, since the last insert. */
	held: string[];
	/** The last write of `held` to the clipboard succeeded. */
	heldOnClipboard: boolean;
	/** Utterance index the HUD preview shows (VERBA-71); `null` = none. */
	previewIndex: number | null;
	/** Utterances below this index are placed: their previews are stale. */
	placed: number;
}

function newRun(): Run {
	return {
		id: null, target: null, glossary: null, cleanupReady: true, cleanupWarned: false, accessibilityShown: false,
		heldWarned: false, queue: Promise.resolve(), received: 0, inserted: 0, held: [], heldOnClipboard: false,
		previewIndex: null, placed: 0,
	};
}

class TimeoutError extends Error {
	constructor(what: string, ms: number) {
		super(`${what} timed out after ${ms}ms`);
		this.name = 'TimeoutError';
	}
}

/**
 * Runs `run` with a signal that aborts after `ms`; rejects with a
 * {@link TimeoutError} then, even if `run` never settles. A late settle is
 * consumed so it cannot surface as an unhandledRejection.
 */
function withAbortTimeout<T>(run: (signal: AbortSignal) => Promise<T>, ms: number): Promise<T> {
	const controller = new AbortController();
	return new Promise<T>((resolve, reject) => {
		let done = false;
		const timer = setTimeout(() => {
			done = true;
			controller.abort();
			reject(new TimeoutError('the operation', ms));
		}, ms);
		run(controller.signal).then(
			(v) => { clearTimeout(timer); if (!done) { resolve(v); } },
			(e) => { clearTimeout(timer); if (!done) { reject(e); } },
		);
	});
}

function withTimeout<T>(op: Promise<T>, ms: number, what: string): Promise<T> {
	return new Promise<T>((resolve, reject) => {
		let done = false;
		const timer = setTimeout(() => { done = true; reject(new TimeoutError(what, ms)); }, ms);
		op.then(
			(v) => { clearTimeout(timer); if (!done) { resolve(v); } },
			(e) => { clearTimeout(timer); if (!done) { reject(e); } },
		);
	});
}

function errText(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}
