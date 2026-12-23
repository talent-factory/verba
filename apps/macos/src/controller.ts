import { cleanupLanguageContext, DEFAULT_ACTIVATION, NoSpeechError, type ActivationMode, type CleanupProviderKind, type CleanupService } from '@verba/core';
import { deliver, type DeliveryPorts, type Intent } from './delivery';
import type { DictationState } from './visualization/statePresentation';
import { HUD_MESSAGES, type HudMessage } from './visualization/messagePresentation';
import type { CleanupStatus, HistoryDelivery, HistoryEntryInput, TargetApp } from './history/historyEntry';
import type { StartTarget } from './startTarget';
import { t } from './i18n';
import { protectsBeforeTemplate, restoreOuterWhitespace, UNREADABLE_SELECTION, type SelectionCapture, type SelectionMeta, type SelectionPort } from './selectionContext';

export type InvokeFn = <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>;

/** Window-UI surface the controller drives (implemented by `ui.ts`). */
export interface ControllerUi {
	setPhase(text: string): void;
	/**
	 * `latched` (only meaningful for `'recording'`): the recording keeps running
	 * without a held key (toggle tap or the hotkey), so the HUD says how to stop.
	 */
	setState(state: DictationState, latched?: boolean): void;
	showMessage(message: HudMessage): void;
	/**
	 * Characters of Claude's cleanup answer received so far (VERBA-66), shown
	 * on the HUD while the state is `processing`; `0` = back to the plain label.
	 */
	showCleanupProgress(chars: number): void;
	/** The template chosen for the running dictation (VERBA-88), for HUD and tray. */
	showTemplate(name: string): void;
	showTranscript(text: string): Promise<void>;
	showAccessibilityOnboarding(onOpenSettings: () => Promise<void>): Promise<void>;
}

/**
 * Everything the controller needs from the host, injected so the dictation
 * flow is unit-testable: `@tauri-apps/api` is ESM-only and cannot be loaded
 * by the CommonJS test build, so no module under test may import it directly
 * (same pattern as `DeepgramTauriProvider`). `wiring.ts` builds the real set.
 */
export interface ControllerDeps {
	deepgram: {
		/**
		 * Resolves the API key (Keychain read, possibly a macOS access dialog or the
		 * key prompt) *before* the transcribe timeout starts, so a slow user answer
		 * can't time out and discard the recording. `signal` aborts when the
		 * key-prep timeout fires, so an open key prompt is dismissed instead of
		 * lingering into the next dictation. Optional for test fakes.
		 */
		prepareApiKey?(signal?: AbortSignal): Promise<void>;
		/**
		 * `offlineFallback`: Deepgram was unreachable and the recording was
		 * transcribed locally instead (VERBA-17); the HUD says so. `contextHints`
		 * (VERBA-68): this dictation's terms from {@link ControllerDeps.contextHints},
		 * `[]` when none arrived in time; the host appends them to the glossary.
		 * `glossary` (VERBA-87): this dictation's list from
		 * {@link ControllerDeps.projectGlossary}, `null` = the global one.
		 */
		transcribe(audioPath: string, signal?: AbortSignal, contextHints?: string[], glossary?: string[] | null): Promise<{ text: string; detectedLanguage?: string; mixedLanguages?: true; offlineFallback?: boolean }>;
		/**
		 * The transcribe bound for the provider in use right now (VERBA-17: local
		 * whisper on a large model needs longer than Deepgram). `undefined` keeps
		 * {@link ControllerDeps.transcribeTimeoutMs}. Read per dictation.
		 */
		timeoutMs?(): number | undefined;
		/** Which provider transcribes right now; picks the timeout message. */
		kind?(): 'deepgram' | 'local';
		/**
		 * Audio seconds Deepgram billed for the last request, cleared on read
		 * (VERBA-51). Read after every transcription attempt, also a failed one:
		 * an empty transcript (`NoSpeechError`) was billed. Optional for tests.
		 */
		takeBilledAudioSec?(): number | undefined;
	};
	cleanup: {
		/**
		 * Core's `CleanupService.process`, plus `meta`: the host fills in the
		 * template it chose (`wiring.ts` picks it per surface), so the history
		 * entry can name it. Per call, so overlapping flows can't mix it up.
		 * `onProgress` (VERBA-66): Claude's answer is streamed and its length so
		 * far reported (`0` = no count, e.g. the local model took over).
		 */
		process(
			transcript: string,
			context: Parameters<CleanupService['process']>[1],
			signal?: AbortSignal,
			meta?: CleanupMeta,
			onProgress?: (chars: number) => void,
		): Promise<string>;
		/**
		 * Resolves the cleanup (Anthropic) key *before* the cleanup timeout starts,
		 * under the key-prep bound, so a key prompt never runs inside the 30s
		 * cleanup budget. Rejects when there is no key: cleanup is skipped and the
		 * raw transcript delivered. `signal` aborts with the key-prep timeout.
		 * Optional for test fakes.
		 */
		prepareApiKey?(signal?: AbortSignal): Promise<void>;
	};
	notifier: { init(): Promise<void>; info(msg: string): void; warn(msg: string): void; error(msg: string): void };
	store: { init(): Promise<void> };
	invoke: InvokeFn;
	ui: ControllerUi;
	/**
	 * Upper bound on the cleanup step (default {@link DEFAULT_CLEANUP_TIMEOUT_MS}).
	 * A stalled Claude call must never hang the flow; on timeout we fall back to
	 * the raw transcript, exactly as for an outright cleanup error. Overridable
	 * so tests can drive the timeout path without waiting.
	 */
	cleanupTimeoutMs?: number;
	/**
	 * Upper bound on the transcription step (default {@link DEFAULT_TRANSCRIBE_TIMEOUT_MS}).
	 * A stalled Deepgram call must never hang the flow. Unlike cleanup there is no
	 * transcript to fall back to, so on timeout we abort the request (via
	 * `cancel_request`, so no API cost is wasted) and fail the dictation cleanly to
	 * idle+error rather than freezing in "Transcribing…". Overridable so tests can
	 * drive the timeout path without waiting.
	 */
	transcribeTimeoutMs?: number;
	/**
	 * Upper bound on the recording-stop step (default {@link DEFAULT_STOP_CAPTURE_TIMEOUT_MS}).
	 * `stop_capture` blocks on a channel until the native capture thread finalizes the
	 * WAV and reports its path; the cpal/CoreAudio stream teardown deliberately runs
	 * *after* that, on the (never-joined) capture thread, so a teardown hang can no
	 * longer stall this step. The bound therefore guards the finalize handshake — a
	 * stuck `hound` finalize / disk, or the thread dying before it reports — turning an
	 * otherwise indefinite "Transcribing…" freeze into a recoverable idle+error.
	 * Overridable so tests can drive the timeout path without waiting.
	 */
	stopCaptureTimeoutMs?: number;
	/**
	 * Upper bound on API-key preparation (default {@link DEFAULT_KEY_PREP_TIMEOUT_MS}).
	 * Key resolution runs outside the transcribe timeout because it may wait on the
	 * user (macOS Keychain access dialog, key prompt), but it must still be bounded:
	 * an unanswered dialog would otherwise leave the flow stuck in "Transcribing…"
	 * with every hotkey press ignored. Overridable for tests.
	 */
	keyPrepTimeoutMs?: number;
	/**
	 * Whether a key prompt during this flow could not hand focus back to the
	 * target app (see `KeyPromptCoordinator.takeFocusLost`). When true, the
	 * Verba window may still be frontmost, so delivery is skipped and the
	 * transcript is shown instead of ⌘V-pasting into Verba. Optional for tests.
	 */
	keyPromptFocusLost?: () => Promise<boolean>;
	/**
	 * Records the app the user is dictating into as the focus hand-back target
	 * for key prompts in this flow (see `KeyPromptCoordinator.captureFlowTarget`).
	 * Called when recording stops, before `stop_capture` and therefore before
	 * any Keychain dialog or key prompt can come to the front. A rejection is
	 * logged and ignored, so it can never skip `stop_capture` and leave the
	 * microphone running. Optional for tests.
	 */
	captureKeyPromptTarget?: () => Promise<void>;
	/** Routing ports for delivering the finished transcript (agent pane / paste). */
	delivery: DeliveryPorts;
	/** Minimum hold before a press starts recording (default 200ms). */
	holdThresholdMs?: number;
	/**
	 * Current `activation.mode` (VERBA-11), read on every key event so a tray
	 * change applies live. Default: push-to-talk.
	 */
	activationMode?: () => ActivationMode;
	/** Schedules `fn` after `ms`; returns a canceller. Injectable for tests. */
	schedule?: (fn: () => void, ms: number) => () => void;
	/**
	 * Toggles the native run-loop heartbeat (macOS) around the transcribe →
	 * cleanup → deliver flow so the hidden WebView's IPC responses are delivered
	 * without a key press (see `heartbeat.rs`). Optional / no-op in tests.
	 */
	setDictationActive?: (active: boolean) => void;
	/**
	 * Reads the {@link StartTarget} (VERBA-97). Started next to `start_capture`
	 * (never delays it), dropped by Esc and awaited after the transcription, at
	 * most {@link historyTimeoutMs}; a failure or stall means `null`.
	 */
	captureTarget(): Promise<StartTarget | null>;
	/**
	 * Local dictation history (VERBA-13). `captureTarget` reads the app in front
	 * when recording stops (bounded; `null` on failure), only for its Secure
	 * Input state: the entry names the {@link StartTarget};
	 * `record` stores the finished dictation after delivery, bounded by
	 * {@link historyTimeoutMs} so a stalled write can never hang the flow. Never
	 * called when Secure Input was on at stop or blocked the paste (often a
	 * password field). Optional (tests, history unavailable).
	 */
	history?: {
		captureTarget(): Promise<TargetApp | null>;
		/**
		 * `audioPath` is this dictation's own recording (from `stop_capture`):
		 * only that file may become the entry's audio, never a later one.
		 */
		record(entry: HistoryEntryInput, audioPath: string | null): Promise<void>;
	};
	/** Upper bound on each history call (default {@link DEFAULT_HISTORY_TIMEOUT_MS}). */
	historyTimeoutMs?: number;
	/**
	 * Context hints (VERBA-68): `capture` collects identifiers from the window
	 * the user dictates into. Started next to `start_capture` (never delays
	 * it), dropped by Esc, and awaited before the transcription at most
	 * {@link contextHintsWaitMs}; a failure or stall only means no hints.
	 * Optional (tests, hints off).
	 */
	contextHints?: { capture(): Promise<string[]> };
	/**
	 * The template for the start target (VERBA-88): `preview` names it once the
	 * target is read, only for display; the cleanup chooses again for the same
	 * target (the config may have changed) and reports through {@link CleanupMeta.onTemplate}. A stall or rejection only means
	 * no name on the HUD. Optional (tests).
	 */
	template?: { preview(target: StartTarget | null): Promise<string> };
	/**
	 * Project glossary (VERBA-87): `capture` resolves the global glossary merged
	 * with the one of the repo the user dictates into, `null` without one. Same
	 * lifecycle as {@link contextHints} and awaited together with them; the
	 * result goes to this dictation's transcription and cleanup only. A failure
	 * or stall means the global glossary. Optional (tests).
	 * `targetPid`: read nothing unless that app is still in front.
	 */
	projectGlossary?: { capture(targetPid?: number): Promise<string[] | null> };
	/**
	 * Selected text (VERBA-89): `capture` reads what is marked in the app the
	 * user dictates into. Same lifecycle as {@link contextHints}; the text goes
	 * to this dictation's cleanup only. `required`: the active template works
	 * on the selection, so a cleanup that fails before the host has chosen the
	 * template must not paste the raw transcript. `copy` (VERBA-98) runs next to
	 * the transcription, only when `needsCopy`. Optional (tests).
	 */
	selection?: SelectionPort;
	/** Wait for hints, project glossary and selection after the recording stopped (default {@link DEFAULT_CONTEXT_HINTS_WAIT_MS}). */
	contextHintsWaitMs?: number;
	/** Wait for the selection copied by ⌘C (default {@link DEFAULT_SELECTION_COPY_WAIT_MS}). */
	selectionCopyWaitMs?: number;
	/**
	 * API cost tracking (VERBA-51). `init` runs after `store.init()` (the
	 * tracker reads the loaded store). The `track*` calls are synchronous and
	 * persist in the background; a throw is logged and never affects the flow.
	 * A discarded recording (Esc) never reaches transcription, so it costs
	 * nothing. Optional (tests).
	 */
	costs?: CostPort;
}

/** The controller's view of the host's cost tracking (see {@link ControllerDeps.costs}). */
export interface CostPort {
	init(): Promise<void>;
	trackDeepgram(audioDurationSec: number): void;
	trackClaude(inputTokens: number, outputTokens: number): void;
}

/** How a recording is held; see `DictationController.recordingSource`. */
type RecordingSource = 'hold' | 'latched';

/** A right-⌘ / right-⌥ release as reported by the event tap (`ptt:up`). */
export interface PttRelease {
	intent: Intent;
	/** Another key, modifier or mouse button was involved: not a clean tap. */
	chorded: boolean;
	/** Secure Event Input was on at some point of the press, so a chord may have gone unseen. */
	secureInput: boolean;
	/**
	 * How long the key was held, measured by the event tap. Decides hold vs.
	 * tap in `both` mode: the arm timer runs in the hidden WebView and may
	 * fire late. Unknown → the timer decides.
	 */
	heldMs?: number;
}

/** Filled in by the host's cleanup (see {@link ControllerDeps.cleanup}). */
export interface CleanupMeta extends SelectionMeta {
	/** Set by the caller: the target whose template and code context apply (VERBA-97). */
	target?: StartTarget | null;
	templateName?: string;
	/** Called by the host once it has chosen the template (VERBA-88), before the cleanup runs. */
	onTemplate?: (name: string) => void;
	/** Tokens Claude billed for this cleanup (VERBA-51); unset if no call was billed. */
	usage?: { inputTokens: number; outputTokens: number };
	/**
	 * Set by the controller once the flow has read {@link usage}. A cleanup
	 * that completes after that (it timed out, but the call was still billed)
	 * must record its tokens itself instead of leaving them in `usage`.
	 */
	settled?: boolean;
	/**
	 * Who cleans the transcript (VERBA-15), set by the cleanup switch before
	 * the local model starts: `local` = the simplified local cleanup (Ollama),
	 * which the HUD then says (and a timeout names). Unset = Claude (test fakes).
	 */
	cleanedBy?: CleanupProviderKind;
	/** Claude was unreachable and the local model cleans instead (only with `cleanedBy: 'local'`). */
	offlineFallback?: boolean;
}

/**
 * Default bound per history IPC call. A local SQLite write is milliseconds; this
 * only trips on a stall, which must not keep the flow from returning to idle.
 */
const DEFAULT_HISTORY_TIMEOUT_MS = 2000;

/**
 * Default wait for the context hints after the recording stopped (VERBA-68).
 * They are collected during the recording; a slow collection is dropped.
 */
export const DEFAULT_CONTEXT_HINTS_WAIT_MS = 300;

/**
 * Default wait for the selection copied by ⌘C (VERBA-98), above the native
 * bounds (modifier keys 1.5 s, saving the clipboard 1 s, the copy 1.6 s).
 */
const DEFAULT_SELECTION_COPY_WAIT_MS = 5000;

/**
 * Default cleanup timeout. The Claude cleanup call is normally a few seconds;
 * this is a safety ceiling that only trips on a genuine stall (network /
 * Anthropic slowness), turning an indefinite hang into the raw-transcript
 * fallback.
 */
const DEFAULT_CLEANUP_TIMEOUT_MS = 30_000;

/** Minimum gap between two HUD progress updates during the cleanup (VERBA-66). */
const CLEANUP_PROGRESS_INTERVAL_MS = 250;

/**
 * Default transcription timeout. A Deepgram call is normally a few seconds; this
 * safety ceiling matches the native `deepgram_transcribe` reqwest timeout so a
 * genuine network / Deepgram stall turns an indefinite "Transcribing…" freeze
 * into a recoverable idle+error instead.
 */
const DEFAULT_TRANSCRIBE_TIMEOUT_MS = 30_000;

/**
 * Default recording-stop timeout. Finalizing the WAV is normally instantaneous;
 * this only trips if that finalize handshake hangs (e.g. a stuck disk / `hound`
 * finalize) or the capture thread dies before reporting — not on the cpal stream
 * teardown, which now runs after `stop_capture` has already returned.
 */
const DEFAULT_STOP_CAPTURE_TIMEOUT_MS = 10_000;

/**
 * Default API-key preparation timeout. Generous because it waits on a human
 * (Keychain access dialog, key prompt); it only exists so an unanswered dialog
 * can't freeze the flow forever.
 */
const DEFAULT_KEY_PREP_TIMEOUT_MS = 120_000;

/** How long an actionable HUD message stays before auto-hiding. */
const HUD_MESSAGE_MS = 5000;

/**
 * Owns the dictation flow on top of injected host adapters.
 *
 * **M2 (shipped):** the hotkey toggles microphone capture; on stop, the
 * recording is transcribed and the transcript is shown in the window.
 *
 * **M3 (this milestone):** the transcript runs through `CleanupService`
 * (raw-transcript fallback when the key prompt is cancelled or the API
 * fails) and is delivered via `deliver()`: the target the recording
 * started in (VERBA-97) gets it: a herdr agent pane directly (with an optional
 * submit Enter), everything else by a clipboard + ⌘V paste, including the
 * secure-input handling for terminals that block the synthetic ⌘V. The
 * window only appears for the Accessibility onboarding or when delivery
 * fails.
 */
export class DictationController {
	// Single source of truth for the flow. The visualization state and the
	// hotkey guards read the SAME field, so they can never drift and the
	// impossible "recording while also processing" combination (which a pair of
	// booleans would admit) is unrepresentable. Mutate only via `setState`.
	private state: DictationState = 'idle';
	private readonly cleanupTimeoutMs: number;
	private readonly transcribeTimeoutMs: number;
	private readonly stopCaptureTimeoutMs: number;
	private readonly keyPrepTimeoutMs: number;
	private readonly holdThresholdMs: number;
	private readonly schedule: (fn: () => void, ms: number) => () => void;
	// Intent for the *next* delivery. Set by the push-to-talk key that started the
	// hold; the toggle hotkey always resets it to 'insert'.
	private intent: Intent = 'insert';
	// Non-null while a push is held but the threshold hasn't elapsed yet; its
	// `cancel` disarms the pending start so a short tap never records.
	private arming: { cancel: () => void } | null = null;
	// Guards the window between "threshold elapsed" and "capture actually started",
	// so a release that races the async start is deferred, not dropped.
	private startInFlight = false;
	private pendingStop = false;
	/** Esc arrived while a start was in flight: discard once it has started. */
	private pendingCancel = false;
	/**
	 * How the running (or starting) recording is held: `hold` = a push-to-talk
	 * key is down and its release stops it; `latched` = toggle tap or hotkey, a
	 * clean tap (or the hotkey) stops it. `null` while not recording.
	 */
	private recordingSource: RecordingSource | null = null;
	/** An Esc cancel is stopping the capture; no new recording may start yet. */
	private cancelInFlight = false;
	/** The current right-⌘/⌥ press began while not idle (see {@link handlePttDown}). */
	private pressBeganBusy = false;
	private pendingHudMessage: HudMessage | null = null;
	private hudMessageTimer: (() => void) | null = null;
	private readonly historyTimeoutMs: number;
	private readonly contextHintsWaitMs: number;
	private readonly selectionCopyWaitMs: number;
	/** The running recording's context-hint collection (VERBA-68); never rejects. */
	private contextCapture: Promise<string[]> | null = null;
	/** The running recording's project glossary (VERBA-87); never rejects. */
	private glossaryCapture: Promise<string[] | null> | null = null;
	/** The running recording's target (VERBA-97); never rejects. */
	private targetCapture: Promise<StartTarget | null> | null = null;
	/** The running recording's selected text (VERBA-89); never rejects. */
	private selectionCapture: Promise<SelectionCapture> | null = null;
	/** The running recording's template preview (VERBA-88); identity guards against a late one. */
	private templatePreview: Promise<void> | null = null;
	/** Warn about a failed history write once per session, not per dictation. */
	private historyFailureWarned = false;

	constructor(private readonly deps: ControllerDeps) {
		this.cleanupTimeoutMs = deps.cleanupTimeoutMs ?? DEFAULT_CLEANUP_TIMEOUT_MS;
		this.transcribeTimeoutMs = deps.transcribeTimeoutMs ?? DEFAULT_TRANSCRIBE_TIMEOUT_MS;
		this.stopCaptureTimeoutMs = deps.stopCaptureTimeoutMs ?? DEFAULT_STOP_CAPTURE_TIMEOUT_MS;
		this.keyPrepTimeoutMs = deps.keyPrepTimeoutMs ?? DEFAULT_KEY_PREP_TIMEOUT_MS;
		this.historyTimeoutMs = deps.historyTimeoutMs ?? DEFAULT_HISTORY_TIMEOUT_MS;
		this.contextHintsWaitMs = deps.contextHintsWaitMs ?? DEFAULT_CONTEXT_HINTS_WAIT_MS;
		this.selectionCopyWaitMs = deps.selectionCopyWaitMs ?? DEFAULT_SELECTION_COPY_WAIT_MS;
		this.holdThresholdMs = deps.holdThresholdMs ?? DEFAULT_ACTIVATION.holdThresholdMs;
		this.schedule = deps.schedule ?? ((fn, ms) => { const t = setTimeout(fn, ms); return () => clearTimeout(t); });
	}

	/** Updates the flow state and mirrors it to the visualization surfaces. */
	private setState(state: DictationState): void {
		// A new non-idle state (e.g. a fresh recording) takes over the pill, so a
		// still-pending HUD-message hide timer must be cancelled — otherwise it
		// would fire mid-flow and hide the HUD.
		if (state !== 'idle' && this.hudMessageTimer) {
			this.hudMessageTimer();
			this.hudMessageTimer = null;
		}
		this.state = state;
		this.deps.ui.setState(state, state === 'recording' && this.recordingSource === 'latched');
	}

	private activationMode(): ActivationMode {
		return this.deps.activationMode?.() ?? DEFAULT_ACTIVATION.mode;
	}

	/**
	 * Shows an actionable message on the HUD for HUD_MESSAGE_MS, then hides it.
	 * Tray goes idle immediately (the flow is done); the logical state is idle so
	 * a new hotkey press is accepted. Called from `finally` instead of the plain
	 * idle so the message isn't stomped by the flow's end-of-run idle.
	 */
	private surfaceHudMessage(message: HudMessage): void {
		this.state = 'idle';
		this.deps.ui.showMessage(message);
		this.hudMessageTimer = this.schedule(() => {
			this.hudMessageTimer = null;
			this.deps.ui.setState('idle');
		}, HUD_MESSAGE_MS);
	}

	/** Requests permissions and loads persisted state. Call once at startup. */
	async init(): Promise<void> {
		// Don't block startup (and hotkey registration in main.ts) on the
		// notification-permission dialog: it's best-effort per the Notifier
		// contract, and on this menu-bar (Accessory-policy) app the system
		// dialog isn't reliably raised to the front, so awaiting it can hang
		// indefinitely with no visible sign anything is wrong.
		void this.deps.notifier.init();
		await this.deps.store.init();
		// After the store: the cost tracker reads it synchronously when built.
		try {
			await this.deps.costs?.init();
		} catch (err) {
			console.warn(`[Verba] cost tracking unavailable: ${errText(err)}`);
		}
	}

	/**
	 * Nothing is recording, starting, being discarded or in flight. A continuous
	 * session (VERBA-65, `continuous.ts`) may only start then.
	 */
	isIdle(): boolean {
		return this.state === 'idle' && !this.startInFlight && !this.cancelInFlight && this.arming === null;
	}

	/**
	 * Invoked by the global hotkey. First press starts capture; second press
	 * stops it, transcribes, cleans up, and pastes.
	 */
	async handleHotkey(): Promise<void> {
		// Busy (transcribing/processing) → ignore. Idle → start. Recording → stop.
		if (this.state === 'transcribing' || this.state === 'processing') { return; }
		// Symmetric with the PTT guards: a start already in flight (from a PTT
		// hold that just crossed the threshold) must not be raced by a second
		// `start_capture`. A pending PTT arm that hasn't fired yet is cancelled
		// so it can't fire later and start a second capture.
		if (this.cancelInFlight) { return; }
		// A second press while the start is still in flight stops it once it
		// has started (like a clean tap), instead of being dropped.
		if (this.startInFlight) { this.pendingStop = true; this.intent = 'insert'; return; }
		if (this.arming) { this.arming.cancel(); this.arming = null; }
		if (this.state === 'idle') {
			// The toggle path has no held intent, so it always delivers as 'insert'.
			this.intent = 'insert';
			// Through `beginRecording`: a tap or Esc during the start round-trip
			// is queued (pendingStop/pendingCancel), never a second start.
			await this.beginRecording('latched');
			return;
		}
		// A toggle-driven stop never carries a PTT-held submit intent — a real key
		// release (handlePttUp) is the only path allowed to honor `this.intent` as
		// set by handlePttDown.
		this.intent = 'insert';
		await this.stopAndTranscribe();
	}

	/**
	 * Right-⌘ / right-⌥ pressed. In `push-to-talk` and `both` mode this arms a
	 * hold timer; only a hold past the threshold records. `toggle` mode acts on
	 * the release only (see {@link handlePttUp}). A press that is already a
	 * chord (`chorded`: e.g. Control held before right-⌥ in Ctrl+Alt+D) never
	 * arms: otherwise a hold past the threshold would start a recording that
	 * the hotkey then immediately stops.
	 */
	async handlePttDown(intent: Intent, chorded = false): Promise<void> {
		// A press that begins while Verba is busy must not start a recording
		// when it ends after the flow is back to idle (toggle/both tap).
		this.pressBeganBusy = this.state !== 'idle' || this.startInFlight || this.cancelInFlight;
		if (this.activationMode() === 'toggle' || chorded) { return; }
		if (this.state !== 'idle' || this.arming || this.startInFlight || this.cancelInFlight) { return; }
		this.intent = intent;
		// `arm` is this hold's own identity token. A real scheduler's cancel()
		// (clearTimeout) already guarantees a cancelled timer never fires, but the
		// identity check below makes that guarantee explicit rather than assumed:
		// even if this closure somehow ran after `this.arming` was cleared or
		// replaced (cancelled by `handleHotkey`/`handlePttUp`, or superseded by a
		// newer arm), it must be a no-op instead of starting a second recording.
		const arm: { cancel: () => void } = { cancel: () => {} };
		arm.cancel = this.schedule(() => {
			if (this.arming !== arm) { return; }
			this.arming = null;
			if (this.state !== 'idle' || this.startInFlight || this.cancelInFlight) { return; }
			void this.beginRecording('hold');
		}, this.holdThresholdMs);
		this.arming = arm;
	}

	/**
	 * The held right-⌘ / right-⌥ press just became a chord (another key,
	 * modifier or mouse button): a pending hold is dropped, so right-⌘ + C held
	 * a little too long never starts an empty recording. A recording that has
	 * already started is not affected.
	 */
	handlePttChord(): void {
		if (this.arming) { this.arming.cancel(); this.arming = null; }
	}

	/**
	 * Right-⌘ / right-⌥ released. `release` comes from the event tap: which key,
	 * and whether the press was a chord (another key, modifier or mouse button
	 * involved — e.g. right-⌥ in Ctrl+Alt+D, right-⌘+C). Without it the release
	 * counts as a chord, so it can end a held recording but never toggle.
	 *
	 * - A short press in `push-to-talk` mode → nothing.
	 * - A short *clean* tap in `both` mode, or any clean press in `toggle` mode,
	 *   while idle → starts a latched recording.
	 * - A held recording → stops, delivering with the held key's intent.
	 * - A latched recording (tap or hotkey) → a clean release stops it with the
	 *   released key's intent (right-⌘ = insert, right-⌥ = insert + submit);
	 *   a chord (e.g. right-⌘+Tab to switch apps) leaves it running.
	 *
	 * A clean release under Secure Event Input neither starts nor stops a
	 * latched recording: the tap gets no keyDown events then, so a chord
	 * (right-⌘+V) would look clean. Esc, the hotkey and the release of a held
	 * recording still work.
	 */
	async handlePttUp(release?: PttRelease): Promise<void> {
		const r: PttRelease = release ?? { intent: this.intent, chorded: true, secureInput: false };
		const clean = !r.chorded;
		// A clean release only counts as a tap if Secure Input could not hide a chord.
		const cleanTap = clean && !r.secureInput;
		const beganBusy = this.pressBeganBusy;
		this.pressBeganBusy = false;
		const mayStart = clean && !r.secureInput && !this.cancelInFlight && !beganBusy;
		const both = this.activationMode() === 'both';
		// Hold vs. tap by the measured duration where known; otherwise the
		// arm timer decided (it may be throttled in the hidden WebView).
		const short = r.heldMs === undefined || r.heldMs < this.holdThresholdMs;
		// `both`: the hold timer fired late, but the press was a short clean tap.
		const lateTap = both && mayStart && r.heldMs !== undefined && r.heldMs < this.holdThresholdMs;
		if (this.arming) {
			this.arming.cancel();
			this.arming = null;
			// A long press whose timer never fired is a hold, not a tap: nothing.
			if (both && mayStart && short && this.state === 'idle') {
				await this.beginRecording('latched');
			}
			return;
		}
		if (this.startInFlight) {
			// A hold's release always stops (unless it was really a tap); a
			// latched start only by a clean tap seen outside Secure Input.
			if (this.recordingSource === 'hold') {
				if (lateTap) { this.recordingSource = 'latched'; } else { this.pendingStop = true; }
			} else if (cleanTap) {
				this.pendingStop = true;
				this.intent = r.intent;
			}
			return;
		}
		if (this.state === 'recording') {
			if (this.recordingSource === 'hold' && lateTap) {
				// Was a tap after all: keep recording, now latched.
				this.recordingSource = 'latched';
				this.setState('recording');
				return;
			}
			if (this.recordingSource === 'latched') {
				// Under Secure Input a shortcut (right-⌘+V in a password field or
				// a secure terminal) looks clean: it must not end the recording.
				// Esc, Ctrl+Alt+D or a tap outside Secure Input stop it.
				if (!cleanTap) { return; }
				this.intent = r.intent;
			}
			await this.stopAndTranscribe();
			return;
		}
		if (this.state === 'idle' && this.activationMode() === 'toggle' && mayStart) {
			await this.beginRecording('latched');
		}
	}

	/**
	 * Esc pressed (VERBA-11). While recording (any mode, any source) the
	 * recording is discarded: nothing is transcribed, cleaned, delivered or
	 * stored. A pending push-to-talk hold is disarmed. Has no effect while idle
	 * or once the recording has stopped (transcribing/processing). The tap is
	 * passive: the frontmost app receives the Esc as well.
	 */
	async handleCancel(): Promise<void> {
		if (this.arming) { this.arming.cancel(); this.arming = null; return; }
		if (this.startInFlight) { this.pendingCancel = true; this.pendingStop = false; return; }
		if (this.state !== 'recording' || this.cancelInFlight) { return; }
		await this.cancelRecording();
	}

	/** Starts capture (after the hold threshold, or on a toggle tap); handles a release or Esc that races the start. */
	private async beginRecording(source: RecordingSource): Promise<void> {
		this.startInFlight = true;
		this.recordingSource = source;
		await this.startRecording(source);
		this.startInFlight = false;
		const stop = this.pendingStop;
		const cancel = this.pendingCancel;
		this.pendingStop = false;
		this.pendingCancel = false;
		if (this.state !== 'recording') { return; }
		if (cancel) {
			await this.cancelRecording();
		} else if (stop) {
			await this.stopAndTranscribe();
		}
	}

	private async startRecording(source: RecordingSource): Promise<void> {
		try {
			this.recordingSource = source;
			// Run next to the capture start, so they never delay it (VERBA-68).
			const targetCapture = this.startSideCapture({ capture: () => this.deps.captureTarget() }, null, 'reading the start target');
			const contextCapture = this.startSideCapture(this.deps.contextHints, [], 'context hints');
			const glossaryCapture = this.startSideCapture(this.deps.projectGlossary, null, 'project glossary');
			const selectionCapture = this.startSideCapture(this.deps.selection, UNREADABLE_SELECTION, 'selected text');
			this.contextCapture = null;
			this.glossaryCapture = null;
			this.targetCapture = null;
			this.selectionCapture = null;
			const templatePreview = this.startTemplatePreview(targetCapture);
			await this.deps.invoke('start_capture');
			this.contextCapture = contextCapture;
			this.glossaryCapture = glossaryCapture;
			this.targetCapture = targetCapture;
			this.selectionCapture = selectionCapture;
			this.deps.ui.setPhase(t('phase.recording'));
			this.setState('recording');
			this.showTemplatePreview(templatePreview);
			this.deps.notifier.info(t('notify.recording'));
		} catch (err) {
			// Stay idle: never entered the recording state, so the hotkey can retry.
			this.recordingSource = null;
			this.deps.notifier.error(t('notify.recordingFailed', { error: errText(err) }));
		}
	}

	/**
	 * Discards the running recording: leaves 'recording' at once (HUD shows
	 * "Aufnahme verworfen"), then stops the capture and deletes the file.
	 * `cancelInFlight` keeps a new recording from racing the stop; bounded by
	 * the stop timeout. The heartbeat runs meanwhile so the hidden WebView gets
	 * the `stop_capture` reply.
	 */
	private async cancelRecording(): Promise<void> {
		this.cancelInFlight = true;
		this.recordingSource = null;
		this.contextCapture = null;
		this.glossaryCapture = null;
		this.targetCapture = null;
		this.selectionCapture = null;
		this.templatePreview = null;
		this.deps.setDictationActive?.(true);
		this.deps.ui.setPhase(t('phase.idle'));
		this.surfaceHudMessage(HUD_MESSAGES.cancelled);
		this.deps.notifier.info(t('notify.recordingDiscarded'));
		try {
			const wavPath = await this.stopCaptureWithTimeout((late) => { void this.discardCapture(late); });
			await this.discardCapture(wavPath);
		} catch (err) {
			if (err instanceof StopCaptureTimeoutError) {
				this.deps.notifier.error(
					t('notify.discardStopTimeout', { ms: this.stopCaptureTimeoutMs })
				);
			} else {
				console.warn(`[Verba] stopping the discarded recording failed: ${errText(err)}`);
			}
		} finally {
			this.cancelInFlight = false;
			this.deps.setDictationActive?.(false);
		}
	}

	private async stopAndTranscribe(): Promise<void> {
		// Keep the hidden WebView's run loop awake for the whole transcribe →
		// cleanup → deliver span: every step here awaits a native IPC response, any
		// of which can otherwise stall until a key press wakes the loop (the
		// "stuck at 'Verarbeite mit Claude…'" bug). Turned off again in `finally`.
		this.deps.setDictationActive?.(true);
		// Leave 'recording' synchronously (before the first await) so a re-entrant
		// hotkey press during transcription is ignored by `handleHotkey`.
		this.deps.ui.setPhase(t('phase.transcribing'));
		this.recordingSource = null;
		this.setState('transcribing');
		// Taken synchronously, so a later recording can't hand its hints to this one.
		const contextCapture = this.contextCapture;
		this.contextCapture = null;
		const glossaryCapture = this.glossaryCapture;
		this.glossaryCapture = null;
		const targetCapture = this.targetCapture;
		this.targetCapture = null;
		const selectionCapture = this.selectionCapture;
		this.selectionCapture = null;
		this.templatePreview = null;
		// Set once there is text to keep; written in `finally`, so every
		// delivery path (including the early return below) is covered.
		let historyEntry: HistoryEntryInput | null = null;
		/** Secure Input was on at stop, or its state is unknown: keep no entry. */
		let historyTargetSecure = false;
		/** This dictation's recording, handed to the history entry. */
		let historyAudioPath: string | null = null;
		/** Filled by the host's cleanup (template name, billed tokens). */
		const cleanupMeta: CleanupMeta = {
			onTemplate: (name) => {
				// Not after the flow is over: a late choice must not mark the next dictation.
				if (!cleanupMeta.settled && this.state === 'processing') { this.showTemplate(name); }
			},
		};
		try {
			// Drop a focus-lost flag left by an earlier flow that failed before
			// delivery; only a prompt in *this* flow may block this flow's paste.
			await this.deps.keyPromptFocusLost?.();
			// Normally the user's app is still frontmost here: nothing of Verba's has
			// come to the front in this flow yet (the HUD is non-activating), and a
			// Keychain access dialog or key prompt can only appear after
			// `stop_capture`, in prepareApiKey. (If Verba's window still shows an
			// earlier transcript, no target is captured and a prompt falls back to
			// reading the frontmost app when it opens.) Guarded: a failure here must
			// not skip `stop_capture`, or the microphone would keep recording.
			await this.deps.captureKeyPromptTarget?.().catch((err: unknown) => {
				console.warn(`[Verba] could not capture the key-prompt target app: ${errText(err)}`);
			});
			// For the history: whether the user is in a password field now, read at
			// the same moment as above. Only *started* here and awaited after
			// `stop_capture`: a slow read must never keep the microphone running.
			// Bounded and never rejecting.
			const stopRead = this.captureHistoryTarget();
			const wavPath = await this.stopCaptureWithTimeout();
			historyAudioPath = wavPath;
			const atStop = await stopRead;
			// A failed or stalled read leaves the Secure Input state unknown:
			// privacy first (N5), no entry rather than a possible password.
			historyTargetSecure = atStop === null || atStop.secureInput;
			// Outside the transcribe timeout: a Keychain access dialog or the key
			// prompt waits on the user and must not count against the 30s bound —
			// but it has its own, longer bound so an unanswered dialog can't freeze
			// the flow.
			const prepareDeepgram = this.deps.deepgram.prepareApiKey;
			if (prepareDeepgram) {
				await this.withKeyPrepTimeout(
					(signal) => prepareDeepgram.call(this.deps.deepgram, signal),
					() => new KeyPrepTimeoutError(this.keyPrepTimeoutMs),
				);
			}
			// Together, so the two waits don't add up.
			const [contextHints, glossary, reported] = await Promise.all([
				this.takeSideCapture(contextCapture, [], 'context hints', this.contextHintsWaitMs),
				this.takeSideCapture(glossaryCapture, null, 'project glossary', this.contextHintsWaitMs),
				this.takeSideCapture(selectionCapture, UNREADABLE_SELECTION, 'selected text', this.contextHintsWaitMs),
			]);
			let selection = reported;
			const selectionPort = this.deps.selection;
			// Next to the transcription (VERBA-98), and only now: no modifier of a
			// push-to-talk is held any more, and no key prompt is open.
			const copying = selectionPort?.needsCopy(reported)
				? this.startSideCapture({ capture: () => this.copySelection(selectionPort, targetCapture) }, UNREADABLE_SELECTION, 'copying the selected text')
				: null;
			if (selectionPort) {
				const required = selectionPort.required();
				// A template that needs the selection fails with this reason itself.
				if (selection.kind === 'too-long' && !required) { this.deps.notifier.warn(t('notify.selectionTooLong')); }
			}
			let transcription: { text: string; detectedLanguage?: string; mixedLanguages?: true; offlineFallback?: boolean };
			try {
				transcription = await this.withTranscribeTimeout((signal) =>
					this.deps.deepgram.transcribe(wavPath, signal, contextHints, glossary)
				);
			} finally {
				// Also after a failure: an empty transcript (no speech) was billed.
				this.trackDeepgramCost();
			}
			const { text: transcript, detectedLanguage } = transcription;
			const target = await this.takeSideCapture(targetCapture, null, 'the start target', this.historyTimeoutMs);
			cleanupMeta.target = target;
			if (copying) {
				selection = await this.takeSideCapture(copying, UNREADABLE_SELECTION, 'the copied selection', this.selectionCopyWaitMs);
			}
			if (selectionPort) {
				cleanupMeta.selection = selection;
				// Until the host has chosen the template (`applySelectionRules`).
				cleanupMeta.protectSelection = protectsBeforeTemplate(selection, selectionPort.required());
			}
			// Deepgram was offline, whisper stepped in (VERBA-17). Later outcomes
			// (Secure Input, delivery failure) replace this hint.
			if (transcription.offlineFallback) { this.pendingHudMessage = HUD_MESSAGES.offlineFallback; }

			this.deps.ui.setPhase(t('phase.processing'));
			this.setState('processing');
			let text = transcript;
			let cleanupStatus: CleanupStatus = 'cleaned';
			/** The raw transcript must not replace the selected text (VERBA-89): shown, not pasted. */
			let keepSelection = false;
			const cleanupFailed = (status: CleanupStatus, reason: string, rawFallbackText: string): void => {
				cleanupStatus = status;
				keepSelection = cleanupMeta.protectSelection === true;
				this.deps.notifier.warn(keepSelection ? t('notify.selectionKept', { error: reason }) : rawFallbackText);
			};
			const recordAs = (delivery: HistoryDelivery): void => {
				historyEntry = {
					createdAt: Date.now(),
					rawTranscript: transcript,
					cleanedText: text,
					// Only a finished cleanup used a template.
					templateName: cleanupStatus === 'cleaned' ? cleanupMeta.templateName ?? null : null,
					cleanupStatus,
					delivery,
					intent: this.intent,
					targetBundleId: target?.bundleId ?? null,
					targetAppName: target?.name ?? null,
					detectedLanguage: detectedLanguage ?? null,
				};
			};
			// Outside the cleanup timeout, like the Deepgram key: a key prompt here
			// waits on the user and must not be cut off mid-typing by the 30s bound.
			let cleanupKeyReady = true;
			const prepareCleanup = this.deps.cleanup.prepareApiKey;
			if (prepareCleanup) {
				try {
					await this.withKeyPrepTimeout(
						(signal) => prepareCleanup.call(this.deps.cleanup, signal),
						() => new Error(t('error.keyPromptTimeout', { s: Math.round(this.keyPrepTimeoutMs / 1000) })),
					);
				} catch (err) {
					cleanupKeyReady = false;
					cleanupFailed('skipped', errText(err), t('notify.cleanupSkipped', { error: errText(err) }));
				}
			}
			if (cleanupKeyReady) {
				const progress = this.cleanupProgress();
				try {
					// A stall (not just a thrown error) must also fall back: the cleanup
					// call has no short timeout of its own, so without this a hung request
					// would freeze the flow in "Processing…" indefinitely instead of
					// pasting the raw transcript.
					text = await this.withCleanupTimeout((signal) =>
						this.deps.cleanup.process(
							transcript,
							{
								...cleanupLanguageContext(transcription),
								...(glossary && { glossary }),
								...(selection.kind === 'text' && { selectedText: selection.text }),
							},
							signal, cleanupMeta, progress.report,
						)
					);
					// Only the simplified local cleanup ran (VERBA-15): say so, every
					// time, so a weaker result is never mistaken for Claude's.
					if (cleanupMeta.cleanedBy === 'local') {
						this.pendingHudMessage = transcription.offlineFallback ? HUD_MESSAGES.offlineAllLocal
							: cleanupMeta.offlineFallback ? HUD_MESSAGES.cleanupOfflineFallback
								: HUD_MESSAGES.localCleanup;
					}
				} catch (err) {
					// Cleanup is refinement, not a gate: a cancelled key prompt, an
					// API failure, or a timeout must never cost the user their dictation.
					if (err instanceof CleanupTimeoutError) {
						// A stall is systemic (network down / Anthropic outage), unlike a
						// benign cancelled key prompt — surface it distinctly so a
						// degraded service is noticeable rather than looking like a skip.
						// The local model (selected, or Claude's offline fallback) is not Claude.
						const local = cleanupMeta.cleanedBy === 'local';
						cleanupFailed(
							'raw-fallback',
							t(local ? 'error.cleanupTimeoutLocal' : 'error.cleanupTimeout'),
							t(local ? 'notify.cleanupTimeoutLocal' : 'notify.cleanupTimeout', { ms: this.cleanupTimeoutMs }),
						);
					} else {
						cleanupFailed('raw-fallback', errText(err), t('notify.cleanupSkipped', { error: errText(err) }));
					}
				} finally {
					progress.stop();
				}
			}

			// Also waits for a still-running focus hand-back of a key prompt in this
			// flow, so the ⌘V below can't race the window hide.
			if (await this.deps.keyPromptFocusLost?.()) {
				// A key prompt in this flow revealed the Verba window and focus could
				// not be handed back to the target app: a ⌘V now would land in Verba
				// (VERBA-40). Show the transcript instead, so the text isn't lost.
				this.deps.notifier.warn(t('notify.focusNotReturned'));
				this.pendingHudMessage = HUD_MESSAGES.deliveryFailed;
				recordAs('shown');
				await this.deps.ui.showTranscript(text);
				this.deps.ui.setPhase(t('phase.idle'));
				return;
			}
			if (keepSelection) {
				this.pendingHudMessage = HUD_MESSAGES.selectionKept;
				recordAs('shown');
				await this.deps.ui.showTranscript(text);
				this.deps.ui.setPhase(t('phase.idle'));
				return;
			}

			try {
				// Read again only when there is whitespace to give back (VERBA-89), and
				// in the start app: another one may be in front by now (VERBA-97).
				const padded = cleanupStatus === 'cleaned' && cleanupMeta.transformsSelection
					&& selection.kind === 'text' && selection.text !== selection.text.trim();
				const now = padded && selectionPort && target
					? await this.takeSideCapture(
						this.startSideCapture(
							{ capture: () => copying ? selectionPort.copy(target.id) : selectionPort.capture(target.pid) },
							UNREADABLE_SELECTION, 'selected text',
						),
						UNREADABLE_SELECTION, 'selected text', copying ? this.selectionCopyWaitMs : this.contextHintsWaitMs,
					)
					: UNREADABLE_SELECTION;
				const outcome = await deliver(restoreOuterWhitespace(text, selection, now), this.intent, target, this.deps.delivery);
				// Secure Input often means a password field: never keep that text.
				if (outcome !== 'secure-input') {
					recordAs(
						outcome === 'needs-accessibility' ? 'shown'
							: outcome === 'focus-changed' || outcome === 'target-lost' ? 'failed'
								// The history contract (`history_v1`) has no own value for it: it was pasted.
								: outcome === 'pasted-no-submit' ? 'pasted'
									: outcome
					);
				}
				if (outcome === 'needs-accessibility') {
					// Only the paste path needs Accessibility — deliver() already
					// returned via herdr above if that path applied, so reaching this
					// outcome means nothing was delivered yet. Not a delivery failure:
					// no deliveryFailed HUD, no error notifier, same onboarding UX the
					// old upfront gate used to show.
					await this.deps.ui.showAccessibilityOnboarding(() => this.deps.invoke('open_accessibility_settings'));
					await this.deps.ui.showTranscript(text);
				} else if (outcome === 'secure-input') {
					// Secure Event Input (e.g. a terminal with "Secure Keyboard Entry")
					// swallowed the synthetic ⌘V; the transcript is on the clipboard for
					// the user to paste manually. Warn distinctly so it doesn't look like
					// a normal paste that silently did nothing.
					this.deps.notifier.warn(t('notify.secureInput'));
					this.pendingHudMessage = HUD_MESSAGES.secureInput;
				} else if (outcome === 'focus-changed') {
					// A Verba menu stayed open and would have received the ⌘V.
					this.deps.notifier.warn(t('notify.focusChanged'));
					this.pendingHudMessage = HUD_MESSAGES.secureInput;
				} else if (outcome === 'target-lost') {
					// VERBA-97: never pasted into whatever is in front instead.
					this.deps.notifier.warn(t('notify.targetLost'));
					this.pendingHudMessage = HUD_MESSAGES.secureInput;
				} else if (outcome === 'not-submitted') {
					// The text landed (herdr send-text, or paste) but the Enter/submit
					// step failed. Not a delivery failure — the transcript is NOT
					// re-delivered and NOT shown as failed, just a warn to press Enter.
					this.deps.notifier.warn(t('notify.notSubmitted'));
				} else if (outcome === 'pasted-no-submit') {
					// Submit on a surface that is not an agent: pasted, Enter deliberately
					// skipped (VERBA-58). Since VERBA-52 `info` is log-only, so say it on
					// the HUD; no banner, it is not an error and would fire on every such
					// dictation.
					this.deps.notifier.info(t('notify.pastedNoSubmit'));
					this.pendingHudMessage = HUD_MESSAGES.submitSkipped;
				} else if (outcome === 'herdr') {
					// herdr fires the submit Enter itself, so a submit intent really was sent.
					this.deps.notifier.info(this.intent === 'submit' ? t('notify.sent') : t('notify.inserted'));
				} else {
					// 'pasted': an insert, or a submit on an agent surface via the paste
					// fallback (Enter pressed). Never claim "sent" here; the rare
					// agent-paste-fallback-with-Enter case is acceptably under-claimed.
					this.deps.notifier.info(t('notify.pasted'));
				}
				this.deps.ui.setPhase(t('phase.idle'));
			} catch (err) {
				// The window is the fallback surface: the user must never lose text.
				this.deps.notifier.error(t('notify.deliveryFailed', { error: errText(err) }));
				this.pendingHudMessage = HUD_MESSAGES.deliveryFailed;
				recordAs('failed');
				await this.deps.ui.showTranscript(text);
			}
		} catch (err) {
			if (err instanceof StopCaptureTimeoutError) {
				// The native capture thread hung while finalizing the WAV (the finalize
				// handshake never completed). Recover to idle instead of freezing forever
				// in "Transcribing…" — the recording is lost, but the app stays usable.
				this.deps.notifier.error(
					t('notify.stopTimeout', { ms: this.stopCaptureTimeoutMs })
				);
			} else if (err instanceof TranscribeTimeoutError) {
				// A stalled Deepgram request. Unlike cleanup there's no transcript to
				// fall back to, so this is a hard failure — the request was already
				// aborted (via cancel_request) so no API cost is wasted; recover to idle.
				this.deps.notifier.error(
					t(this.deps.deepgram.kind?.() === 'local' ? 'notify.transcribeTimeoutLocal' : 'notify.transcribeTimeout', { ms: err.timeoutMs })
				);
			} else {
				if (err instanceof NoSpeechError) {
					this.pendingHudMessage = HUD_MESSAGES.noSpeech;
				}
				this.deps.notifier.error(t('notify.error', { error: errText(err) }));
			}
			this.deps.ui.setPhase(t('phase.idle'));
		} finally {
			// Claude tokens of this dictation's cleanup. A cleanup that is still
			// running (timed out) sees `settled` and records its own tokens.
			this.trackClaudeCost(cleanupMeta);
			// Before the heartbeat stops: the IPC reply must still reach the hidden
			// WebView. Bounded, never throws.
			// Secure Input when recording stopped means a password field was the
			// target: keep nothing, whatever the delivery path (Rust checks again
			// at write time).
			if (historyEntry && !historyTargetSecure) { await this.recordHistory(historyEntry, historyAudioPath); }
			// The recording is not needed any more, whether or not an entry was
			// written (Secure Input, history off, no text): delete it now instead
			// of leaving it in the cache until the next recording.
			if (historyAudioPath) { await this.discardCapture(historyAudioPath); }
			// Flow done — stop the heartbeat so it doesn't tick while idle.
			this.deps.setDictationActive?.(false);
			if (this.pendingHudMessage) {
				const message = this.pendingHudMessage;
				this.pendingHudMessage = null;
				this.surfaceHudMessage(message);
			} else {
				this.setState('idle');
			}
		}
	}

	/**
	 * Runs the cleanup with an upper time bound. `run` receives an AbortSignal;
	 * on timeout we abort it and reject with a {@link CleanupTimeoutError} so the
	 * caller falls back to the raw transcript.
	 *
	 * The abort now cancels the in-flight request end-to-end: the macOS transport
	 * (a Tauri `invoke`, see `anthropicTauriFetch.ts`) bridges the abort to the
	 * native `cancel_request` command (TF-521), so a timeout stops the reqwest
	 * rather than letting it run to its own timeout and still bill Anthropic. The
	 * user-visible flow never stalls regardless, because the timeout rejects on
	 * its own timer even if `run` never settles (a hang outside the request, e.g.
	 * a key prompt, is bounded too). A settle that arrives *after* the timeout can
	 * no longer change the outcome; its late result/rejection is logged (never
	 * lost) and kept from surfacing as an unhandledRejection.
	 */
	/** Records the audio Deepgram billed for the last request, if any; never throws. */
	private trackDeepgramCost(): void {
		try {
			const sec = this.deps.deepgram.takeBilledAudioSec?.();
			if (sec !== undefined && sec > 0) { this.deps.costs?.trackDeepgram(sec); }
		} catch (err) {
			console.warn(`[Verba] could not record the Deepgram cost: ${errText(err)}`);
		}
	}

	/**
	 * The HUD progress callback for one cleanup (VERBA-66). Reports at most one
	 * count per {@link CLEANUP_PROGRESS_INTERVAL_MS} (each update re-shows the
	 * pill; a reset to `0` always goes through) and nothing once `stop` ran or
	 * the flow left `processing`: a late chunk after a timeout must not bring
	 * back the processing pill over the next state or a HUD message.
	 */
	private cleanupProgress(): { report: (chars: number) => void; stop: () => void } {
		let live = true;
		let lastAt = -Infinity;
		return {
			report: (chars) => {
				if (!live || this.state !== 'processing') { return; }
				const now = Date.now();
				if (chars > 0 && now - lastAt < CLEANUP_PROGRESS_INTERVAL_MS) { return; }
				lastAt = chars > 0 ? now : -Infinity;
				try {
					this.deps.ui.showCleanupProgress(chars);
				} catch (err) {
					console.warn('[Verba] cleanup progress display failed (non-fatal):', err);
				}
			},
			stop: () => { live = false; },
		};
	}

	/** Records the Claude tokens of this dictation's cleanup, once; never throws. */
	private trackClaudeCost(meta: CleanupMeta): void {
		const usage = meta.usage;
		meta.usage = undefined;
		meta.settled = true;
		if (!usage) { return; }
		try {
			this.deps.costs?.trackClaude(usage.inputTokens, usage.outputTokens);
		} catch (err) {
			console.warn(`[Verba] could not record the Claude cost: ${errText(err)}`);
		}
	}

	/** Starts the template preview (VERBA-88); `null` = no name. Never rejects. */
	private async startTemplatePreview(target: Promise<StartTarget | null> | null): Promise<string | null> {
		try {
			return await this.deps.template?.preview(await target) ?? null;
		} catch (err) {
			console.warn(`[Verba] template preview failed: ${errText(err)}`);
			return null;
		}
	}

	/** Shows the preview when it arrives, only while its own recording still runs. */
	private showTemplatePreview(preview: Promise<string | null>): void {
		const shown: Promise<void> = preview.then((name) => {
			if (name !== null && this.templatePreview === shown && this.state === 'recording') { this.showTemplate(name); }
		});
		this.templatePreview = shown;
	}

	private showTemplate(name: string): void {
		try {
			this.deps.ui.showTemplate(name);
		} catch (err) {
			console.warn(`[Verba] showing the template failed (non-fatal): ${errText(err)}`);
		}
	}

	/**
	 * Starts a collection that runs next to the recording (context hints
	 * VERBA-68, project glossary VERBA-87); `null` without the port. Never
	 * rejects: a failure is logged and yields `fallback`.
	 */
	private startSideCapture<T>(port: { capture(): Promise<T> } | undefined, fallback: T, what: string): Promise<T> | null {
		if (!port) { return null; }
		const failed = (err: unknown): T => {
			console.warn(`[Verba] ${what} failed: ${errText(err)}`);
			return fallback;
		};
		try {
			return port.capture().catch(failed);
		} catch (err) {
			failed(err);
			return null;
		}
	}

	private async copySelection(port: SelectionPort, target: Promise<StartTarget | null> | null): Promise<SelectionCapture> {
		const id = (await target)?.id;
		return id === undefined ? UNREADABLE_SELECTION : port.copy(id);
	}

	/** The result of a {@link startSideCapture}, or `fallback` when it is not there within the wait. */
	private async takeSideCapture<T>(capture: Promise<T> | null, fallback: T, what: string, waitMs: number): Promise<T> {
		if (!capture) { return fallback; }
		try {
			return await withTimeout(capture, waitMs, `collecting ${what}`);
		} catch (err) {
			console.warn(`[Verba] ${errText(err)}; going on without`);
			return fallback;
		}
	}

	/** Reads the app in front at stop for the history; `null` on failure or stall. */
	private async captureHistoryTarget(): Promise<TargetApp | null> {
		const history = this.deps.history;
		if (!history) { return null; }
		try {
			return await withTimeout(history.captureTarget(), this.historyTimeoutMs, 'reading the target app');
		} catch (err) {
			console.warn(`[Verba] history: ${errText(err)}`);
			return null;
		}
	}

	/**
	 * Stores the finished dictation. A failure or stall costs only the entry,
	 * never the flow: logged, and surfaced once per session.
	 */
	/** Deletes this dictation's recording (`discard_capture`); bounded, never throws. */
	private async discardCapture(path: string): Promise<void> {
		try {
			await withTimeout(Promise.resolve(this.deps.invoke('discard_capture', { path })), this.historyTimeoutMs, 'deleting the recording');
		} catch (err) {
			console.warn(`[Verba] ${errText(err)}`);
		}
	}

	private async recordHistory(entry: HistoryEntryInput, audioPath: string | null): Promise<void> {
		const history = this.deps.history;
		if (!history) { return; }
		try {
			await withTimeout(history.record(entry, audioPath), this.historyTimeoutMs, 'saving the history entry');
		} catch (err) {
			console.warn(`[Verba] history: ${errText(err)}`);
			if (!this.historyFailureWarned) {
				this.historyFailureWarned = true;
				this.deps.notifier.warn(t('notify.historyFailed', { error: errText(err) }));
			}
		}
	}

	private withCleanupTimeout(run: (signal: AbortSignal) => Promise<string>): Promise<string> {
		const controller = new AbortController();
		return new Promise<string>((resolve, reject) => {
			let timedOut = false;
			const timer = setTimeout(() => {
				timedOut = true;
				controller.abort();
				reject(new CleanupTimeoutError(this.cleanupTimeoutMs));
			}, this.cleanupTimeoutMs);
			run(controller.signal).then(
				(value) => {
					clearTimeout(timer);
					if (timedOut) {
						console.warn('[Verba] cleanup completed after timeout; raw transcript already used');
						return;
					}
					resolve(value);
				},
				(err) => {
					clearTimeout(timer);
					if (timedOut) {
						// Already fell back to the raw transcript. Log the real cause
						// (the abort we triggered, or a late API error) so a stall's
						// root cause isn't lost, and consume it here so it can't
						// surface as an unhandledRejection.
						console.warn(`[Verba] cleanup rejected after timeout: ${errText(err)}`);
						return;
					}
					reject(err);
				}
			);
		});
	}

	/**
	 * Runs the transcription with an upper time bound. `run` receives an
	 * AbortSignal; on timeout we abort it — which the provider bridges to the
	 * native `cancel_request` command so the in-flight Deepgram reqwest is
	 * stopped, not left to run to its own timeout (TF-521) — and reject with a
	 * {@link TranscribeTimeoutError}. Unlike cleanup there is no fallback text, so
	 * the caller fails the dictation to idle+error. The timeout rejects on its own
	 * timer even if `run` never settles, so a stall can't freeze the flow; a settle
	 * that arrives after the timeout is logged and consumed so it can't surface as
	 * an unhandledRejection.
	 */
	private withTranscribeTimeout<T>(run: (signal: AbortSignal) => Promise<T>): Promise<T> {
		const controller = new AbortController();
		const timeoutMs = this.deps.deepgram.timeoutMs?.() ?? this.transcribeTimeoutMs;
		return new Promise<T>((resolve, reject) => {
			let timedOut = false;
			const timer = setTimeout(() => {
				timedOut = true;
				controller.abort();
				reject(new TranscribeTimeoutError(timeoutMs));
			}, timeoutMs);
			run(controller.signal).then(
				(value) => {
					clearTimeout(timer);
					if (timedOut) {
						console.warn('[Verba] transcription completed after timeout; recording already abandoned');
						return;
					}
					resolve(value);
				},
				(err) => {
					clearTimeout(timer);
					if (timedOut) {
						console.warn(`[Verba] transcription rejected after timeout: ${errText(err)}`);
						return;
					}
					reject(err);
				}
			);
		});
	}

	/**
	 * Runs an API-key preparation (Deepgram, or the cleanup key) with an upper
	 * time bound ({@link keyPrepTimeoutMs}). On timeout the signal passed to
	 * `prepare` is aborted (which dismisses an open key prompt, and keeps a late
	 * one from opening) and the call rejects with `timeoutError()`; a late settle
	 * is logged and consumed so it can't surface as unhandledRejection.
	 */
	private withKeyPrepTimeout(prepare: (signal: AbortSignal) => Promise<void>, timeoutError: () => Error): Promise<void> {
		const controller = new AbortController();
		return new Promise<void>((resolve, reject) => {
			let timedOut = false;
			const timer = setTimeout(() => {
				timedOut = true;
				// Dismisses an open key prompt (VERBA-40): without the abort the form
				// stayed open, and the next dictation stacked a second one on top.
				controller.abort();
				reject(timeoutError());
			}, this.keyPrepTimeoutMs);
			prepare(controller.signal).then(
				() => {
					clearTimeout(timer);
					if (!timedOut) { resolve(); }
				},
				(err) => {
					clearTimeout(timer);
					if (timedOut) {
						console.warn(`[Verba] API key preparation rejected after timeout: ${errText(err)}`);
						return;
					}
					reject(err);
				}
			);
		});
	}

	/**
	 * Invokes `stop_capture` with an upper time bound. The native capture thread
	 * finalizes the WAV and reports its path over a channel, which `stop_capture`
	 * awaits (`done_rx.recv()`) — it does *not* join the thread, and the cpal/CoreAudio
	 * stream teardown runs afterward off that path, so a teardown hang can't block here.
	 * Without this bound a stuck *finalize* (or a thread that dies before reporting)
	 * would still freeze the flow in "Transcribing…"; on timeout we reject with a
	 * {@link StopCaptureTimeoutError} and abandon the recording. Tauri's `invoke` can't
	 * be cancelled, so a genuinely stuck native thread leaks until the app restarts; a
	 * late settlement is logged (never lost) and consumed so it can't surface as an
	 * unhandledRejection. `onLateResolve` receives a WAV path that arrives after the
	 * timeout (the Esc path deletes it: a discarded recording must not stay on disk).
	 */
	private stopCaptureWithTimeout(onLateResolve?: (path: string) => void): Promise<string> {
		const op = this.deps.invoke<string>('stop_capture');
		return new Promise<string>((resolve, reject) => {
			let timedOut = false;
			const timer = setTimeout(() => {
				timedOut = true;
				reject(new StopCaptureTimeoutError(this.stopCaptureTimeoutMs));
			}, this.stopCaptureTimeoutMs);
			op.then(
				(value) => {
					clearTimeout(timer);
					if (timedOut) {
						console.warn('[Verba] stop_capture resolved after timeout; recording was already abandoned');
						onLateResolve?.(value);
						return;
					}
					resolve(value);
				},
				(err) => {
					clearTimeout(timer);
					if (timedOut) {
						console.warn(`[Verba] stop_capture rejected after timeout: ${errText(err)}`);
						return;
					}
					reject(err);
				}
			);
		});
	}
}

/** Raised by {@link DictationController} when cleanup exceeds its time budget. */
class CleanupTimeoutError extends Error {
	constructor(timeoutMs: number) {
		super(`cleanup timed out after ${timeoutMs}ms`);
		this.name = 'CleanupTimeoutError';
	}
}

/** Raised by {@link DictationController} when transcription exceeds its time budget. */
class KeyPrepTimeoutError extends Error {
	constructor(ms: number) {
		super(`no API key available after ${Math.round(ms / 1000)}s — the Keychain access dialog or the key prompt was not answered; dictation cancelled. Try again.`);
		this.name = 'KeyPrepTimeoutError';
	}
}

class TranscribeTimeoutError extends Error {
	constructor(readonly timeoutMs: number) {
		super(`transcription timed out after ${timeoutMs}ms`);
		this.name = 'TranscribeTimeoutError';
	}
}

/** Raised by {@link DictationController} when finalizing the recording exceeds its time budget. */
class StopCaptureTimeoutError extends Error {
	constructor(timeoutMs: number) {
		super(`stop_capture timed out after ${timeoutMs}ms`);
		this.name = 'StopCaptureTimeoutError';
	}
}

/**
 * Rejects after `ms` if `op` hasn't settled; a late settle is consumed so it
 * can't surface as an unhandledRejection.
 */
function withTimeout<T>(op: Promise<T>, ms: number, what: string): Promise<T> {
	return new Promise<T>((resolve, reject) => {
		let done = false;
		const timer = setTimeout(() => {
			done = true;
			reject(new Error(`${what} timed out after ${ms}ms`));
		}, ms);
		op.then(
			(v) => { clearTimeout(timer); if (!done) { resolve(v); } },
			(e) => { clearTimeout(timer); if (!done) { reject(e); } },
		);
	});
}

function errText(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}
