import { deliver, type DeliveryPorts } from './delivery';
import type { CleanupMeta, ControllerDeps, CostPort, InvokeFn } from './controller';
import type { CleanupStatus, HistoryDelivery, HistoryEntryInput, TargetApp } from './history/historyEntry';
import { HUD_MESSAGES, type HudMessage } from './visualization/messagePresentation';
import { t } from './i18n';

/** Same value as `DEEPGRAM_UNAUTHORIZED` in `streaming.rs` / `transcribe.rs`. */
const UNAUTHORIZED_SENTINEL = 'deepgram_unauthorized';

/** `continuous:utterance` from `streaming.rs`. */
export interface UtteranceEvent {
	sessionId: number;
	index: number;
	text: string;
	detectedLanguage?: string;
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

/** HUD and tray while a session runs (implemented in `wiring.ts`). */
export interface ContinuousUi {
	/** HUD/tray show the running session and how it ends. */
	showContinuous(): void;
	/** A short HUD message; afterwards the HUD returns to the session or hides. */
	flash(message: HudMessage): void;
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
	/** Deepgram refused the key: forget it; returns the message to show. */
	rejectApiKey(): Promise<string>;
	/** Glossary terms, already truncated for Deepgram's `keyterm`. */
	keyterms(): string[];
	/** Deepgram `language` (`multi` or a code). */
	language(): string;
	/** The same cleanup as a single dictation, so the provider choice applies here too. */
	cleanup: ControllerDeps['cleanup'];
	delivery: DeliveryPorts;
	/** The frontmost app's pid; `null` if it is Verba or cannot be read. */
	frontmostPid(): Promise<number | null>;
	history?: ControllerDeps['history'];
	costs?: CostPort;
	notifier: ControllerDeps['notifier'];
	ui: ContinuousUi;
	/** Run-loop heartbeat (`heartbeat.rs`), on for the whole session. */
	setDictationActive?(active: boolean): void;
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
}

type Phase = 'idle' | 'starting' | 'running' | 'ending';

const DEFAULT_CLEANUP_TIMEOUT_MS = 30_000;
const DEFAULT_KEY_PREP_TIMEOUT_MS = 120_000;
const DEFAULT_IO_TIMEOUT_MS = 2000;
/** Rust bounds stop/cancel to 10 s; a little more here. */
const DEFAULT_END_TIMEOUT_MS = 12_000;
const DEFAULT_UTTERANCE_WAIT_MS = 2000;

/**
 * A continuous dictation (VERBA-65) on top of `streaming.rs`: Deepgram's live
 * API segments the speech, every finished utterance is cleaned up and inserted
 * like a single dictation.
 *
 * - **Order:** utterances are processed one after another, in the order they
 *   arrive (cleanup, then delivery). Each cleanup is bounded; on a timeout or
 *   error the raw text is inserted, as for a single dictation.
 * - **Target app:** the app in front at start. When an utterance is ready and
 *   another app (or Verba) is in front, it is not inserted: the text (with all
 *   other utterances held back since) goes to the clipboard and the HUD says so.
 * - **Stop** inserts everything said; **Esc** drops only the utterance still in
 *   progress (Rust), utterances already received are still inserted.
 * - **History** gets one entry per utterance (never under Secure Input),
 *   **costs** the Claude tokens per utterance and the streamed seconds once.
 *
 * Kept free of `@tauri-apps/api` for testability; `main.ts` feeds it the
 * hotkey, tray, Esc and the `continuous:*` events.
 */
export class ContinuousSession {
	private phase: Phase = 'idle';
	private sessionId: number | null = null;
	private targetPid: number | null = null;
	/** Stop/Esc arrived while the session was still starting. */
	private pendingEnd: 'stop' | 'cancel' | null = null;
	private cleanupReady = true;
	private cleanupWarned = false;
	private accessibilityShown = false;
	/** Processing chain: one utterance after another. */
	private queue: Promise<void> = Promise.resolve();
	private received = 0;
	private inserted = 0;
	/** Utterances on the clipboard instead of inserted, since the last insert. */
	private held: string[] = [];
	/** Events that arrived before `continuous_start` returned the session id. */
	private early: { utterances: UtteranceEvent[]; ended: SessionSummary[] } = { utterances: [], ended: [] };
	private endWaiter: ((s: SessionSummary) => void) | null = null;
	private utteranceWaiters: Array<() => void> = [];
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
		if (this.phase === 'starting' && this.sessionId === null) { this.early.utterances.push(e); return; }
		if (this.sessionId === null || e.sessionId !== this.sessionId) { return; }
		this.received++;
		this.queue = this.queue
			.then(() => this.processUtterance(e))
			.catch((err: unknown) => console.warn(`[Verba] continuous: utterance ${e.index} failed: ${errText(err)}`));
		const waiters = this.utteranceWaiters;
		this.utteranceWaiters = [];
		for (const w of waiters) { w(); }
	}

	/** `continuous:ended`: the reply to stop/cancel, or Deepgram/the network ended it. */
	handleEnded(s: SessionSummary): void {
		if (this.phase === 'starting' && this.sessionId === null) { this.early.ended.push(s); return; }
		if (this.sessionId === null || s.sessionId !== this.sessionId) { return; }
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
		this.deps.setDictationActive?.(true);
		try {
			// Verba in front (`null`) has no app to insert into.
			const pid = await withTimeout(this.deps.frontmostPid(), this.ioTimeoutMs, 'reading the frontmost app').catch(() => null);
			if (pid === null) {
				this.deps.notifier.warn(t('notify.continuousNoTarget'));
				this.abortStart();
				return;
			}
			this.targetPid = pid;
			// A key prompt below hands focus back to this app (VERBA-40/41).
			await this.deps.captureKeyPromptTarget?.().catch((err: unknown) => {
				console.warn(`[Verba] continuous: could not capture the key-prompt target app: ${errText(err)}`);
			});
			const apiKey = await this.withKeyPrep((signal) => this.deps.liveApiKey(signal));
			// The cleanup key now, not per utterance: no key prompt mid-session.
			const prepareCleanup = this.deps.cleanup.prepareApiKey;
			if (prepareCleanup) {
				try {
					await this.withKeyPrep((signal) => prepareCleanup.call(this.deps.cleanup, signal));
				} catch (err) {
					this.cleanupReady = false;
					this.deps.notifier.warn(t('notify.cleanupSkipped', { error: errText(err) }));
				}
			}
			if (await this.deps.keyPromptFocusLost?.()) {
				this.deps.notifier.warn(t('notify.continuousFocusLost'));
				this.abortStart();
				return;
			}
			const id = await this.deps.invoke<number>('continuous_start', {
				apiKey,
				keyterms: this.deps.keyterms(),
				language: this.deps.language(),
			});
			this.sessionId = id;
			this.phase = 'running';
			this.deps.ui.showContinuous();
			this.deps.notifier.info(t('notify.continuousStarted'));
			const early = this.early;
			this.early = { utterances: [], ended: [] };
			for (const u of early.utterances) { this.handleUtterance(u); }
			for (const s of early.ended) { this.handleEnded(s); }
			const pending = this.pendingEnd;
			this.pendingEnd = null;
			if (pending && this.phase === 'running') { await this.end(pending); }
		} catch (err) {
			let message = errText(err);
			if (message === UNAUTHORIZED_SENTINEL) {
				message = await this.deps.rejectApiKey().catch(() => message);
			}
			this.deps.notifier.error(t('notify.continuousFailed', { error: message }));
			this.abortStart();
		}
	}

	private reset(): void {
		this.sessionId = null;
		this.targetPid = null;
		this.pendingEnd = null;
		this.cleanupReady = true;
		this.cleanupWarned = false;
		this.received = 0;
		this.inserted = 0;
		this.held = [];
		this.early = { utterances: [], ended: [] };
		this.queue = Promise.resolve();
	}

	private abortStart(): void {
		this.phase = 'idle';
		this.pendingEnd = null;
		this.deps.setDictationActive?.(false);
		this.deps.ui.setIdle();
	}

	private async end(kind: 'stop' | 'cancel'): Promise<void> {
		this.phase = 'ending';
		const ended = new Promise<SessionSummary>((resolve) => { this.endWaiter = resolve; });
		let summary: SessionSummary | null = null;
		try {
			summary = await this.deps.invoke<SessionSummary>(kind === 'stop' ? 'continuous_stop' : 'continuous_cancel');
		} catch (err) {
			// E.g. the session ended on its own just now: its `continuous:ended` tells.
			console.warn(`[Verba] continuous: ${kind} failed: ${errText(err)}`);
			summary = await withTimeout(ended, this.endTimeoutMs, 'waiting for the session end').catch(() => null);
		}
		await this.finish(summary, kind);
	}

	/** Lets the queued utterances finish, books the stream cost, returns to idle. */
	private async finish(summary: SessionSummary | null, kind: 'stop' | 'cancel' | null): Promise<void> {
		this.phase = 'ending';
		this.endWaiter = null;
		if (summary) { await this.waitForUtterances(summary.utterances); }
		await this.queue;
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
			this.deps.notifier.error(t('notify.continuousError', { error: 'no reply from the session' }));
		} else {
			this.deps.notifier.info(t('notify.continuousEnded', { count: this.received }));
		}
		this.phase = 'idle';
		this.sessionId = null;
		this.deps.setDictationActive?.(false);
		if (this.held.length > 0) {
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
	private async waitForUtterances(n: number): Promise<void> {
		const deadline = Date.now() + this.utteranceWaitMs;
		while (this.received < n) {
			const left = deadline - Date.now();
			if (left <= 0) {
				console.warn(`[Verba] continuous: ${n - this.received} utterance(s) never arrived`);
				return;
			}
			await new Promise<void>((resolve) => {
				const timer = setTimeout(resolve, left);
				this.utteranceWaiters.push(() => { clearTimeout(timer); resolve(); });
			});
		}
	}

	private async processUtterance(e: UtteranceEvent): Promise<void> {
		const raw = e.text;
		let text = raw;
		let status: CleanupStatus = this.cleanupReady ? 'cleaned' : 'skipped';
		const meta: CleanupMeta = {};
		if (this.cleanupReady) {
			try {
				text = await withAbortTimeout(
					(signal) => this.deps.cleanup.process(raw, { detectedLanguage: e.detectedLanguage }, signal, meta),
					this.cleanupTimeoutMs,
				);
			} catch (err) {
				status = 'raw-fallback';
				// Once per session: a stalled Claude would otherwise warn on every utterance.
				if (!this.cleanupWarned) {
					this.cleanupWarned = true;
					this.deps.notifier.warn(err instanceof TimeoutError
						? t('notify.cleanupTimeout', { ms: this.cleanupTimeoutMs })
						: t('notify.cleanupSkipped', { error: errText(err) }));
				}
			}
		}
		this.trackClaudeCost(meta);
		const target = await this.readTarget();
		const delivery = await this.place(text);
		// Secure Input (now or at the paste) often means a password field: no entry.
		if (delivery !== null && target !== null && !target.secureInput) {
			await this.record({
				createdAt: Date.now(),
				rawTranscript: raw,
				cleanedText: text,
				templateName: status === 'cleaned' ? meta.templateName ?? null : null,
				cleanupStatus: status,
				delivery,
				intent: 'insert',
				targetBundleId: target.bundleId,
				targetAppName: target.name,
				detectedLanguage: e.detectedLanguage ?? null,
			});
		}
	}

	/**
	 * Inserts into the target app, or holds the text on the clipboard. Returns
	 * the history outcome, `null` when Secure Input blocked the paste.
	 */
	private async place(text: string): Promise<HistoryDelivery | null> {
		const pid = await withTimeout(this.deps.frontmostPid(), this.ioTimeoutMs, 'reading the frontmost app').catch(() => null);
		if (pid === null || pid !== this.targetPid) {
			await this.hold(text);
			return 'failed';
		}
		const separated = this.inserted > 0 ? ` ${text}` : text;
		try {
			const outcome = await deliver(separated, 'insert', this.deps.delivery);
			switch (outcome) {
				case 'pasted':
				case 'pasted-no-submit':
				case 'not-submitted':
				case 'herdr':
					this.inserted++;
					this.held = [];
					return outcome === 'herdr' ? 'herdr' : outcome === 'not-submitted' ? 'not-submitted' : 'pasted';
				case 'secure-input':
					await this.hold(text);
					this.deps.notifier.warn(t('notify.secureInput'));
					return null;
				case 'needs-accessibility':
					await this.hold(text);
					if (!this.accessibilityShown) {
						this.accessibilityShown = true;
						await this.deps.ui.showAccessibilityOnboarding(() => this.deps.invoke('open_accessibility_settings'));
					}
					return 'shown';
				case 'focus-changed':
					await this.hold(text);
					return 'failed';
			}
		} catch (err) {
			this.deps.notifier.error(t('notify.deliveryFailed', { error: errText(err) }));
			await this.hold(text);
			return 'failed';
		}
	}

	/** Puts every utterance not inserted since the last insert on the clipboard. */
	private async hold(text: string): Promise<void> {
		this.held.push(text);
		try {
			await withTimeout(
				Promise.resolve(this.deps.invoke('continuous_hold_text', { text: this.held.join(' ') })),
				this.ioTimeoutMs,
				'writing the clipboard',
			);
		} catch (err) {
			console.warn(`[Verba] continuous: ${errText(err)}`);
		}
		if (this.held.length === 1) { this.deps.notifier.warn(t('notify.continuousHeld')); }
		if (this.phase === 'running') { this.deps.ui.flash(HUD_MESSAGES.continuousHeld); }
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
