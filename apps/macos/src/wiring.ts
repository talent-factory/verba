import { CleanupService, DEFAULT_ACTIVATION, LocalCleanupService, type DetectedSurface, type ShortcutsConfig } from '@verba/core';
import { Channel, invoke } from '@tauri-apps/api/core';
import { TauriSecretStore } from './adapters/secretStore';
import { EnvAwareSecretStore } from './adapters/envAwareSecretStore';
import { ResilientSecretStore } from './adapters/resilientSecretStore';
import { TauriKeyValueStore } from './adapters/keyValueStore';
import { TauriNotifier } from './adapters/notifier';
import { TauriHistoryStore } from './adapters/historyStore';
import { DeepgramTauriProvider } from './deepgramTauriProvider';
import { WhisperTauriProvider } from './whisperTauriProvider';
import { TranscriptionSwitch } from './transcriptionSwitch';
import { CleanupSwitch, syncLocalCleanup as applyLocalCleanup } from './cleanupSwitch';
import { createOllamaTauriTransport } from './ollamaTauriTransport';
import { createAnthropicTauriFetch, type FetchStreamEvent } from './adapters/anthropicTauriFetch';
import { createKeytermReporter, transcribeWithNotice } from './keytermNotice';
import { captureProjectGlossary, streamKeyterms } from './projectGlossary';
import { createSelectionPort, withSelectionRules } from './selectionContext';
import { selectTemplate, templateForCleanup, type DictationTarget } from './templateSelection';
import { hideWindow, setPhase, showAccessibilityOnboarding, showKeyForm, showTranscript } from './ui';
import { KeyPromptCoordinator } from './keyPrompt';
import { CleanupKeyGate } from './cleanupKey';
import { DictationController, type ControllerDeps } from './controller';
import { ContinuousSession } from './continuous';
import { ContinuousHud } from './visualization/continuousHud';
import type { DeliveryPorts } from './delivery';
import { loadConfig, applyConfig, cleanupContextFor, agentContextSnippets } from './config/verbaConfig';
import { createVisualization } from './visualization/visualization';
import { setLocalCleanupActive } from './visualization/statePresentation';
import { MacCostTracking } from './costs/costTracking';
import { syncUiLanguage, t } from './i18n';

/** Max. Code-Snippets für die Agent-Scope-Auflösung (grepai --limit). */
const SCOPE_SEARCH_LIMIT = 5;
/** How long a HUD message of the continuous dictation stays (as the controller's). */
const CONTINUOUS_MESSAGE_MS = 5000;

/**
 * CleanupService asks its host for a missing API key from inside `process()`,
 * i.e. within the 30s cleanup timeout. This host never opens a form there: the
 * controller resolves the key beforehand ({@link CleanupKeyGate.prepare}, outside
 * the cleanup timeout), and this only hands over that prepared key.
 */
class TauriCleanupService extends CleanupService {
	constructor(
		private readonly keyGate: CleanupKeyGate,
		...args: ConstructorParameters<typeof CleanupService>
	) {
		super(...args);
	}

	protected async promptForApiKey(): Promise<string | undefined> {
		return this.keyGate.take();
	}
}

/**
 * Builds the production dependency set (Tauri IPC, window UI, Keychain-backed
 * adapters) and hands it to the controller. Kept out of `controller.ts` so the
 * controller never imports the ESM-only `@tauri-apps/api` and stays testable.
 */
export async function createDictationController(): Promise<{
	controller: DictationController;
	reloadConfig: () => Promise<void>;
	notifier: TauriNotifier;
	/** The live config's `shortcuts` section (VERBA-46), re-read after every reload. */
	shortcuts: () => ShortcutsConfig;
	/** The live `history.enabled` (VERBA-69: no last dictation to paste while it is off). */
	historyEnabled: () => boolean;
	/**
	 * The `activation.holdThresholdMs` the controller uses (read once at startup, like the controller),
	 * rounded to whole ms (VERBA-46: a right-⌘/⌥ held that long may record, so no menu).
	 */
	holdThresholdMs: number;
	/** Whether a push-to-talk hold can record at all (live `activation.mode` is not `toggle`). */
	holdCanRecord: () => boolean;
	/** API cost tracking (VERBA-51); `main.ts` routes the `costs` window's reset/refresh to it. */
	costs: MacCostTracking;
	/** Continuous dictation (VERBA-65); `main.ts` routes its hotkey, the tray, Esc and events to it. */
	continuous: ContinuousSession;
}> {
	// Interface language first (VERBA-50): every text below, the first
	// notification included, already uses it. Rust resolves `uiLanguage`.
	await syncUiLanguage(invoke);
	const notifier = new TauriNotifier();
	// A hand-edited config with a JSON syntax error silently resets every setting
	// to defaults; on a menu-bar (Accessory) app console warnings are invisible,
	// so surface it as a notification the user can actually see and act on.
	const notifyMalformedConfig = (): void =>
		notifier.warn(t('notify.malformedConfig'));

	// Every tray change reloads the config: notify only when the number changed.
	let skippedExpansions = 0;
	const notifySkippedExpansions = (count: number): void => {
		if (count > 0 && count !== skippedExpansions) {
			notifier.warn(t('notify.skippedExpansions', { count: String(count) }));
		}
		skippedExpansions = count;
	};
	const configState = { current: await loadConfig(undefined, notifyMalformedConfig, undefined, notifySkippedExpansions) };

	// `activation.insertKey`/`submitKey` are resolved and validated here, but
	// `activation.rs` still hardcodes right-Command/right-Option regardless of
	// their value — remapping isn't wired to the event tap yet. Without this a
	// user who sets a custom key gets a silent no-op; warn once at startup so
	// it's visible instead. Gated on non-default so the common case stays quiet.
	const { insertKey, submitKey } = configState.current.activation;
	if (insertKey !== DEFAULT_ACTIVATION.insertKey || submitKey !== DEFAULT_ACTIVATION.submitKey) {
		notifier.warn(t('notify.customPttKeys'));
	}

	// Keychain failures (denied access dialog, locked keychain) are surfaced
	// instead of silently losing the key or the dictation — see
	// ResilientSecretStore. A failed read behaves differently per consumer:
	// Deepgram falls back to its key prompt (via the KeyPromptCoordinator below);
	// cleanup rejects so it is skipped and the raw transcript is pasted.
	const keychain = new TauriSecretStore();
	const reportKeychainError = (msg: string): void => notifier.error(msg);
	const secrets = new EnvAwareSecretStore(new ResilientSecretStore(keychain, reportKeychainError, 'prompt'));
	const cleanupSecrets = new EnvAwareSecretStore(new ResilientSecretStore(keychain, reportKeychainError, 'throw'));
	// Key prompts run mid-flow and must reveal the Verba window. The coordinator
	// hides it again and re-activates the app the user dictated into before the
	// flow continues, so the later ⌘V lands there and not in Verba; it also keeps
	// a timed-out prompt from lingering (VERBA-40). `restore_focus` resolves true
	// only once the target app is really frontmost again (see focus.rs).
	const keyPrompts = new KeyPromptCoordinator({
		frontmostPid: () => invoke<number | null>('frontmost_app_pid'),
		showForm: showKeyForm,
		hideWindow,
		restoreFocus: (pid) => invoke<boolean>('restore_focus', { pid }),
	});
	// Both prompts get the flow's key-prep signal: on timeout an open form is
	// dismissed, and a form that would open only afterwards (e.g. once a slow
	// Keychain dialog returns) is never shown.
	const deepgramPrompt = (signal?: AbortSignal) => keyPrompts.request(t('ui.keyDeepgram'), signal);
	const cleanupKeyGate = new CleanupKeyGate(cleanupSecrets, (signal) => keyPrompts.request(t('ui.keyAnthropic'), signal));

	const provider = new DeepgramTauriProvider(secrets, deepgramPrompt, invoke, configState.current.transcriptionLanguage);
	// Offline transcription (VERBA-17): whisper.cpp inside the app. The switch
	// reads `transcription.provider` per dictation, so a tray change applies
	// to the next one; Deepgram falls back to it only when offline.
	const whisper = new WhisperTauriProvider(
		configState.current.localModel,
		configState.current.transcriptionLanguage,
		invoke,
	);
	const transcription = new TranscriptionSwitch(() => configState.current.provider, provider, whisper);
	// After startup, a config change or a finished download (which emits
	// `config:changed`): load the local model ahead of the first dictation
	// (no-op if missing) and refresh whether an offline fallback is possible.
	const syncLocalModel = (): void => {
		whisper.setModel(configState.current.localModel);
		if (configState.current.provider === 'local') { whisper.preload(); }
		void transcription.refreshLocalReady();
	};
	syncLocalModel();

	// Route the Anthropic SDK's HTTP through the Rust `anthropic_fetch` command
	// instead of the WebView's `fetch`: from the production build's `tauri://`
	// origin a `fetch` to api.anthropic.com never completes and freezes cleanup
	// (it works under `macos-dev` on http://localhost). The native path has no
	// origin, its own timeout, and a mid-flight cancellation bridge — see
	// anthropicTauriFetch.ts for details.
	const cleanup = new TauriCleanupService(cleanupKeyGate, cleanupSecrets, notifier, {
		dangerouslyAllowBrowser: true,
		// Streamed cleanups (HUD progress, VERBA-66) get their body piece by
		// piece over a Tauri channel (`anthropic_fetch_stream`).
		fetch: createAnthropicTauriFetch(invoke, (onMessage) => {
			const channel = new Channel<FetchStreamEvent>();
			channel.onmessage = onMessage;
			return channel;
		}),
	});
	cleanup.setGlossary(configState.current.glossary);
	cleanup.setExpansions(configState.current.expansions);
	// Local cleanup (VERBA-15): Ollama on the loopback address, through the
	// native `ollama_request`. The switch reads `cleanup.provider` per
	// dictation; Claude falls back to it only when unreachable.
	const localCleanup = new LocalCleanupService(
		createOllamaTauriTransport(invoke),
		configState.current.cleanupLocalModel,
	);
	localCleanup.setGlossary(configState.current.glossary);
	localCleanup.setExpansions(configState.current.expansions);
	const cleanupSwitch = new CleanupSwitch(
		() => configState.current.cleanupProvider,
		{
			prepareApiKey: (signal) => cleanupKeyGate.prepare(signal),
			// Streamed only when someone shows the progress (the single
			// dictation's HUD); otherwise one request, as before.
			process: (transcript, context, signal, onProgress) => onProgress
				? cleanup.processStreaming(transcript, context, onProgress, signal)
				: cleanup.process(transcript, context, signal),
		},
		localCleanup,
	);
	// After startup or a config change: in local mode, load the model ahead
	// of the first dictation (Ollama keeps it for 15 min after each use).
	let localCleanupKey: string | undefined;
	const syncLocalCleanup = (): void => {
		localCleanupKey = applyLocalCleanup(configState.current, {
			setModel: (model) => localCleanup.setModel(model),
			preload: () => localCleanup.preload(),
			setActive: setLocalCleanupActive,
			notReady: (error) => notifier.warn(t('notify.localCleanupNotReady', { error })),
		}, localCleanupKey);
	};
	syncLocalCleanup();

	// Local dictation history (VERBA-13). The policy is read per call from the
	// live config; retention also runs at startup and after a config change.
	const history = new TauriHistoryStore(invoke, () => configState.current.history);
	const pruneHistory = (): void => {
		history.prune().catch((err: unknown) => console.warn('[Verba] history prune failed:', err));
	};
	pruneHistory();

	// API cost tracking (VERBA-51) on the persisted key/value store
	// (`store.json`). The tracker is built in `controller.init()`, after the
	// store has loaded (see MacCostTracking.init).
	const store = new TauriKeyValueStore();
	const costs = new MacCostTracking(store, invoke, notifier);

	const visualization = createVisualization(invoke);
	visualization.setState('idle');

	async function reloadConfig(): Promise<void> {
		try {
			// Reload is the most likely place to hit a malformed hand-edit, so
			// notify here too (not just at the initial load).
			configState.current = await loadConfig(undefined, notifyMalformedConfig, configState.current, notifySkippedExpansions);
			applyConfig(configState.current, {
				setLanguage: (l) => { provider.setLanguage(l); whisper.setLanguage(l); },
				setGlossary: (g) => { cleanup.setGlossary(g); localCleanup.setGlossary(g); },
				setExpansions: (e) => { cleanup.setExpansions(e); localCleanup.setExpansions(e); },
			});
			syncLocalModel();
			syncLocalCleanup();
			// The idle tooltip carries the local-cleanup hint (VERBA-15).
			visualization.refreshTray();
			pruneHistory();
			// A tray change of `uiLanguage` (VERBA-50): re-send the tray text and
			// republish the cost snapshot (tray line, month label) in it.
			if (await syncUiLanguage(invoke)) {
				visualization.refreshTray();
				void costs.publish();
			}
		} catch (err) {
			console.warn('[Verba] reloadConfig failed:', err);
		}
	}

	// Delivery routing: a focused herdr agent pane receives text natively (and an
	// Enter on `submit`); every other surface falls back to the ⌘V paste path.
	const delivery: DeliveryPorts = {
		detectSurface: () => {
			const cfg = configState.current;
			return invoke<DetectedSurface>('detect_surface', {
				agentMarkers: cfg.agentMarkers,
				terminalApps: cfg.terminalApps,
				editorApps: cfg.editorApps,
			});
		},
		herdrSend: (paneId, text, submit) => invoke<'delivered' | 'delivered-not-submitted'>('herdr_send', { paneId, text, submit }),
		paste: (text) => invoke<'pasted' | 'secure-input'>('paste_text', { text }),
		pressEnter: () => invoke<void>('press_enter'),
		hasAccessibility: () => invoke<boolean>('has_accessibility_permission'),
	};

	// Read once: the controller arms push-to-talk holds with this value for the app's lifetime.
	const holdThresholdMs = configState.current.activation.holdThresholdMs;
	// The app in front as a template target. `detect_target` adds the app and an
	// editor's file type (VERBA-88); `detect_surface` only tells agent panes.
	const detectTarget = async (command: 'detect_target' | 'detect_surface'): Promise<DictationTarget> => {
		const cfg = configState.current;
		try {
			return await invoke<DictationTarget>(command, {
				agentMarkers: cfg.agentMarkers,
				terminalApps: cfg.terminalApps,
				editorApps: cfg.editorApps,
			});
		} catch (err) {
			console.warn('[Verba] surface detection failed, using active template:', err);
			return { class: 'generic' };
		}
	};
	// Shared by the single dictation and the continuous one (VERBA-65), so both
	// use the same key handling. The continuous one passes `detect_surface`: a
	// template like E-Mail or JavaDoc wraps its text, which must not happen to
	// every single utterance.
	const cleanupPort = (command: 'detect_target' | 'detect_surface'): ControllerDeps['cleanup'] => ({
		// Runs before the cleanup timeout (see CleanupKeyGate): a key prompt
		// is never cut off mid-typing by the 30s cleanup bound.
		// Claude's key only when Claude cleans; the local model needs none.
		prepareApiKey: (signal) => cleanupSwitch.prepareApiKey(signal),
		// Forward the AbortSignal to core. An abort *before* dispatch is honored
		// (the SDK won't start a retry); a mid-flight abort is bridged by the
		// native Rust fetch to the `cancel_request` command, which stops the
		// in-flight reqwest (TF-521, see anthropicTauriFetch.ts). The
		// controller's `withCleanupTimeout` still bounds the user-visible wait.
		process: async (transcript, context, signal, meta, onProgress) => {
			const cfg = configState.current;
			const surface = await detectTarget(command);
			const template = templateForCleanup(cfg, surface, meta);
			const contextSnippets = await agentContextSnippets(surface, template, invoke, SCOPE_SEARCH_LIMIT, transcript);
			// VERBA-51: hand this call's billed tokens to the controller and
			// consume them, so a later failed call can't count them twice. If
			// the flow already ended (cleanup timed out, raw transcript used),
			// the late but billed call is recorded here directly.
			cleanup.lastUsage = undefined;
			try {
				// The switch records who cleans in `meta` (HUD, timeout message).
				const cleanupContext = cleanupContextFor(cfg, { ...withSelectionRules(context, template, meta), contextSnippets }, template);
				return await cleanupSwitch.process(transcript, cleanupContext, signal, meta, onProgress);
			} finally {
				// (Read back after the await; TS would narrow it to the `undefined` set above.)
				const usage = cleanup.lastUsage as CleanupService['lastUsage'];
				cleanup.lastUsage = undefined;
				if (usage && meta?.settled) {
					costs.trackClaude(usage.inputTokens, usage.outputTokens);
				} else if (usage && meta) {
					meta.usage = usage;
				}
			}
		},
	});
	// Project glossary (VERBA-87): `.verba-glossary.json` of the repo in front,
	// merged with the global one; for the single and the continuous dictation.
	const projectGlossary: ControllerDeps['projectGlossary'] = {
		capture: (targetPid) => captureProjectGlossary(invoke, configState.current, targetPid),
	};
	// VERBA-84: one notice when Deepgram did not get the whole glossary.
	const reportKeyterms = createKeytermReporter(notifier);
	const setDictationActive = (active: boolean): void => { void invoke('set_dictation_active', { active }); };
	const controller = new DictationController({
		// Named `deepgram` for history; routes to Deepgram or local whisper.
		deepgram: {
			prepareApiKey: (signal) => transcription.prepareApiKey(signal),
			// VERBA-68: this dictation's context terms after the glossary.
			transcribe: (audioPath, signal, contextHints, glossary) => {
				const cfg = configState.current;
				const own = glossary ?? cfg.glossary;
				return transcribeWithNotice(
					(terms) => transcription.transcribe(audioPath, terms, signal),
					own, contextHints ?? [], reportKeyterms(own, cfg.transcriptionLanguage),
				);
			},
			takeBilledAudioSec: () => transcription.takeBilledAudioSec(),
			timeoutMs: () => transcription.timeoutMs(),
			kind: () => transcription.kind(),
		},
		cleanup: cleanupPort('detect_target'),
		template: {
			preview: async () => {
				const target = await detectTarget('detect_target');
				return selectTemplate(configState.current, target).name;
			},
		},
		// Context hints (VERBA-68): identifiers from the focused editor/terminal
		// window or herdr pane repo, collected while recording. Opt-in via
		// `transcription.contextHints: true` (VERBA-73); read per dictation.
		contextHints: {
			capture: async () => {
				const cfg = configState.current;
				if (!cfg.contextHints) { return []; }
				return invoke<string[]>('context_hints', { editorApps: cfg.editorApps, terminalApps: cfg.terminalApps });
			},
		},
		projectGlossary,
		// Selected text (VERBA-89): opt-in via `cleanup.selectionContext: true`.
		selection: createSelectionPort(invoke, () => configState.current),
		notifier,
		store,
		costs,
		invoke,
		delivery,
		setDictationActive,
		keyPromptFocusLost: () => keyPrompts.takeFocusLost(),
		history,
		captureKeyPromptTarget: () => keyPrompts.captureFlowTarget(),
		holdThresholdMs,
		// Read per key event, so a tray mode change applies without a restart.
		activationMode: () => configState.current.activation.mode,
		ui: {
			setPhase,
			showTranscript,
			showAccessibilityOnboarding,
			// A session may start while a dictation's HUD message is still up
			// (the controller is idle by then): its delayed "idle" must not
			// hide the running continuous dictation (VERBA-65).
			setState: (state, latched) => {
				if (state === 'idle' && session.isActive()) {
					visualization.showContinuous();
				} else {
					visualization.setState(state, latched);
				}
			},
			showMessage: visualization.showMessage,
			showCleanupProgress: (chars) => visualization.showCleanupProgress(chars),
			showTemplate: (name) => visualization.showTemplate(name),
		},
	});

	// Continuous dictation (VERBA-65): streams via `streaming.rs`, the same
	// cleanup, delivery, history and costs as above, one utterance at a time.
	// Messages and live preview (VERBA-71) share the HUD; `ContinuousHud` decides which one shows.
	const continuousHud = new ContinuousHud({
		showContinuous: () => visualization.showContinuous(),
		showPreview: (text) => visualization.showContinuousPreview(text),
		showHudMessage: (message) => visualization.showHudMessage(message),
		showMessage: (message) => visualization.showMessage(message),
		setIdle: () => visualization.setState('idle'),
		sessionActive: () => session.isActive(),
		controllerIdle: () => controller.isIdle(),
		messageMs: CONTINUOUS_MESSAGE_MS,
	});
	const session = new ContinuousSession({
		invoke,
		provider: () => configState.current.provider,
		liveApiKey: (signal) => provider.liveApiKey(signal),
		rejectApiKey: (usedKey) => provider.rejectApiKey(usedKey),
		projectGlossary,
		keyterms: (sessionGlossary) => ({
			...streamKeyterms(sessionGlossary, configState.current),
			onSent: reportKeyterms(sessionGlossary ?? configState.current.glossary, configState.current.transcriptionLanguage),
		}),
		language: () => configState.current.transcriptionLanguage,
		cleanup: cleanupPort('detect_surface'),
		delivery,
		frontmostPid: () => invoke<number | null>('continuous_frontmost_pid'),
		history,
		costs,
		notifier,
		ui: {
			showContinuous: () => continuousHud.showContinuous(),
			flash: (message) => continuousHud.flash(message),
			showPreview: (text) => continuousHud.showPreview(text),
			clearPreview: () => continuousHud.clearPreview(),
			setIdle: () => visualization.setState('idle'),
			showAccessibilityOnboarding,
		},
		setDictationActive,
		livePreview: () => configState.current.livePreview,
		dictationBusy: () => !controller.isIdle(),
		captureKeyPromptTarget: () => keyPrompts.captureFlowTarget(),
		keyPromptFocusLost: () => keyPrompts.takeFocusLost(),
	});

	return {
		controller,
		reloadConfig,
		notifier,
		shortcuts: () => configState.current.shortcuts,
		historyEnabled: () => configState.current.history.enabled,
		holdThresholdMs: Math.round(holdThresholdMs),
		holdCanRecord: () => configState.current.activation.mode !== 'toggle',
		costs,
		continuous: session,
	};
}
