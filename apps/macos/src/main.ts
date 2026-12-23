import { register, unregister } from '@tauri-apps/plugin-global-shortcut';
import { listen } from '@tauri-apps/api/event';
import { invoke } from '@tauri-apps/api/core';
import { createDictationController } from './wiring';
import { MenuShortcutBinding } from './menuShortcut';
import { PasteLastBinding, applyShortcutBindings } from './pasteLast';
import type { PttRelease } from './controller';
import type { PreviewEvent, SessionSummary, UtteranceEvent } from './continuous';
import { t } from './i18n';
import { cancelOpenPrompts } from './ui';

/** Default global hotkey. User-configurable later (M4); avoids common clashes. */
const HOTKEY = 'Control+Alt+D';
/** Starts/stops a continuous dictation (VERBA-65), like Cmd+Shift+Alt+D in VS Code. */
const CONTINUOUS_HOTKEY = 'Control+Alt+Shift+D';
/** How often the cost snapshot is recomputed without a dictation (VERBA-51). */
const COST_REFRESH_MS = 10 * 60 * 1000;

async function main(): Promise<void> {
	const { controller, reloadConfig, notifier, shortcuts, historyEnabled, holdThresholdMs, holdCanRecord, costs, continuous } = await createDictationController();
	// Opens the tray menu from the keyboard (VERBA-46, `shortcuts.openMenu`):
	// a modifier-only combination is detected by the Rust event tap, a classic
	// shortcut is registered here. Independent of the dictation hotkey below.
	const menuShortcut = new MenuShortcutBinding({
		setModifiers: (modifiers) => invoke<void>('set_menu_shortcut', { modifiers, holdThresholdMs, holdCanRecord: holdCanRecord() }),
		register: (accelerator, onPress) => register(accelerator, (event) => {
			if (event.state === 'Pressed') { onPress(); }
		}),
		unregister: (accelerator) => unregister(accelerator),
		openMenu: () => invoke<void>('open_tray_menu'),
		warn: (message) => notifier.warn(message),
	});
	// Pastes the last dictation again (VERBA-69, `shortcuts.pasteLast`, tray
	// entry): ignored while a dictation runs; Rust does the rest.
	const pasteLast = new PasteLastBinding({
		register: (accelerator, onPress) => register(accelerator, (event) => {
			if (event.state === 'Pressed') { onPress(); }
		}),
		unregister: (accelerator) => unregister(accelerator),
		dictationBusy: () => !controller.isIdle() || continuous.isActive(),
		historyEnabled,
		pasteLast: () => invoke('history_paste_last'),
		warn: (message) => notifier.warn(message),
	});
	// One queue for both bindings: a key may move from one to the other.
	const applyShortcuts = (): Promise<void> => applyShortcutBindings(shortcuts(), menuShortcut, pasteLast);
	let shortcutQueue = applyShortcuts();
	void listen('history:paste-last', () => { void pasteLast.press(); });
	void listen('config:changed', () => {
		void reloadConfig().then(() => {
			shortcutQueue = shortcutQueue.then(applyShortcuts, applyShortcuts);
			return shortcutQueue;
		});
	});
	// The tray (Rust) emits this when it can't persist a settings change; on an
	// Accessory app stderr/console are invisible, so relay it to a notification.
	void listen<string>('config:error', (event) => { notifier.error(t('notify.configError', { error: event.payload })); });
	// No-op sink for the native run-loop heartbeat (heartbeat.rs): its purpose is to
	// wake the main event loop so pending IPC responses reach this hidden WebView
	// during the dictation flow; handling the event itself does nothing.
	void listen('verba:heartbeat', () => {});
	// Cost overview (VERBA-51): the `costs` window asks through Rust; this
	// WebView owns the records (see costTracking.ts).
	void listen('costs:reset-requested', () => { void costs.reset(); });
	void listen('costs:refresh-requested', () => { void costs.publish(); });
	// Recompute now and then, so the tray's month total turns over at the start
	// of a month without a dictation (Rust rebuilds the menu only on a change).
	setInterval(() => { void costs.publish(); }, COST_REFRESH_MS);
	// The window was closed, i.e. hidden (`main_window.rs`).
	void listen('main:closed', () => { cancelOpenPrompts(); });

	await controller.init();

	// Right-⌘ / right-⌥ (push-to-talk, toggle or both — the controller applies
	// `activation.mode`) and Esc. These come from a Rust CGEventTap unrelated to
	// the `@tauri-apps/plugin-global-shortcut` registration below, so they're
	// wired unconditionally here — a hotkey conflict (caught below) must not
	// also take the keys down with it.
	// While a continuous dictation runs (VERBA-65) it owns the microphone:
	// push-to-talk and the dictation hotkey are ignored, Esc ends the session.
	// A press whose down was dropped drops its release too, even when the
	// session has ended in between (it would otherwise start a recording).
	let pttDownDropped = false;
	void listen<{ intent?: unknown; chorded?: unknown } | null>('ptt:down', (event) => {
		pttDownDropped = continuous.isActive();
		if (pttDownDropped) { return; }
		const p = event.payload ?? {};
		// Anything unexpected counts as a chord: such a press never arms a hold.
		void controller.handlePttDown(p.intent === 'submit' ? 'submit' : 'insert', p.chorded !== false);
	});
	// A held press just became a chord (e.g. right-⌘ + C): drop a pending hold.
	void listen('ptt:chord', () => { controller.handlePttChord(); });
	void listen<Partial<PttRelease> | null>('ptt:up', (event) => {
		const dropped = pttDownDropped;
		pttDownDropped = false;
		if (dropped || continuous.isActive()) { return; }
		const p = event.payload ?? {};
		void controller.handlePttUp({
			intent: p.intent === 'submit' ? 'submit' : 'insert',
			// Anything unexpected counts as a chord: it may end a held
			// recording, but never toggles one.
			chorded: p.chorded !== false,
			secureInput: p.secureInput === true,
			heldMs: typeof p.heldMs === 'number' ? p.heldMs : undefined,
		});
	});
	void listen('verba:escape', () => {
		if (continuous.isActive()) { void continuous.cancel(); } else { void controller.handleCancel(); }
	});
	void listen<UtteranceEvent>('continuous:utterance', (event) => { continuous.handleUtterance(event.payload); });
	void listen<PreviewEvent>('continuous:preview', (event) => { continuous.handlePreview(event.payload); });
	void listen<SessionSummary>('continuous:ended', (event) => { continuous.handleEnded(event.payload); });
	// Tray entry "Durchgehendes Diktat starten/beenden".
	void listen('continuous:toggle', () => { void continuous.toggle(); });

	try {
		await register(HOTKEY, (event) => {
			// The plugin fires for both press and release; act on press only.
			if (event.state === 'Pressed' && !continuous.isActive()) {
				void controller.handleHotkey();
			}
		});
		setStatus(t('main.ready', { hotkey: HOTKEY }));
	} catch (err) {
		// The main window is hidden at startup, so `setStatus` alone would leave a
		// dead hotkey with no visible explanation. Surface it via the menu bar.
		console.error('[Verba] Failed to register global shortcut:', err);
		notifier.error(t('notify.hotkeyFailed', { hotkey: HOTKEY }));
		setStatus(t('main.hotkeyFailed', { hotkey: HOTKEY }));
	}
	// Separately: a conflict here must not take the dictation hotkey down, nor the reverse.
	try {
		await register(CONTINUOUS_HOTKEY, (event) => {
			if (event.state === 'Pressed') { void continuous.toggle(); }
		});
	} catch (err) {
		console.error('[Verba] Failed to register the continuous-dictation shortcut:', err);
		notifier.error(t('notify.hotkeyFailed', { hotkey: CONTINUOUS_HOTKEY }));
	}
}

function setStatus(text: string): void {
	const status = document.getElementById('status');
	if (status) { status.textContent = text; }
}

void main();
