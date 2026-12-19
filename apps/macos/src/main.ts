import { register } from '@tauri-apps/plugin-global-shortcut';
import { listen } from '@tauri-apps/api/event';
import { createDictationController } from './wiring';
import type { PttRelease } from './controller';

/** Default global hotkey. User-configurable later (M4); avoids common clashes. */
const HOTKEY = 'Control+Alt+D';

async function main(): Promise<void> {
	const { controller, reloadConfig, notifier } = await createDictationController();
	void listen('config:changed', () => { void reloadConfig(); });
	// The tray (Rust) emits this when it can't persist a settings change; on an
	// Accessory app stderr/console are invisible, so relay it to a notification.
	void listen<string>('config:error', (event) => { notifier.error(`Verba: ${event.payload}`); });
	// No-op sink for the native run-loop heartbeat (heartbeat.rs): its purpose is to
	// wake the main event loop so pending IPC responses reach this hidden WebView
	// during the dictation flow; handling the event itself does nothing.
	void listen('verba:heartbeat', () => {});
	await controller.init();

	// Right-⌘ / right-⌥ (push-to-talk, toggle or both — the controller applies
	// `activation.mode`) and Esc. These come from a Rust CGEventTap unrelated to
	// the `@tauri-apps/plugin-global-shortcut` registration below, so they're
	// wired unconditionally here — a hotkey conflict (caught below) must not
	// also take the keys down with it.
	void listen<{ intent?: unknown; chorded?: unknown } | null>('ptt:down', (event) => {
		const p = event.payload ?? {};
		// Anything unexpected counts as a chord: such a press never arms a hold.
		void controller.handlePttDown(p.intent === 'submit' ? 'submit' : 'insert', p.chorded !== false);
	});
	// A held press just became a chord (e.g. right-⌘ + C): drop a pending hold.
	void listen('ptt:chord', () => { controller.handlePttChord(); });
	void listen<Partial<PttRelease> | null>('ptt:up', (event) => {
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
	void listen('verba:escape', () => { void controller.handleCancel(); });

	try {
		await register(HOTKEY, (event) => {
			// The plugin fires for both press and release; act on press only.
			if (event.state === 'Pressed') {
				void controller.handleHotkey();
			}
		});
		setStatus(`Ready — press ${HOTKEY} to dictate.`);
	} catch (err) {
		// The main window is hidden at startup, so `setStatus` alone would leave a
		// dead hotkey with no visible explanation. Surface it via the menu bar.
		console.error('[Verba] Failed to register global shortcut:', err);
		notifier.error(
			`Verba: could not register the hotkey ${HOTKEY} — another app may already use it. The shortcut won't work until that's resolved.`,
		);
		setStatus(`Could not register ${HOTKEY}. Another app may already use it.`);
	}
}

function setStatus(text: string): void {
	const status = document.getElementById('status');
	if (status) { status.textContent = text; }
}

void main();
