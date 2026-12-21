import { invoke as tauriInvoke } from '@tauri-apps/api/core';
import { cleanupProgressLabel, continuousPresentation, presentationFor, type DictationState } from './statePresentation';
import { t } from '../i18n';
import { accentForSeverity, type HudMessage } from './messagePresentation';

type Invoke = <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>;

/**
 * Drives the two visualization surfaces (tray + HUD) from a dictation state.
 * All calls are best-effort — a failed IPC is logged and swallowed so the
 * dictation flow is never affected.
 */
export function createVisualization(
	invoke: Invoke = tauriInvoke,
): {
	setState(state: DictationState, latched?: boolean): void;
	showMessage(message: HudMessage): void;
	refreshTray(): void;
	showContinuous(): void;
	showHudMessage(message: HudMessage): void;
	showCleanupProgress(chars: number): void;
	showContinuousPreview(text: string): void;
} {
	// The tray's last state, so a language switch (VERBA-50) can re-send its text.
	let trayState: DictationState = 'idle';
	let trayLatched = false;
	/** A continuous dictation runs (VERBA-65); a `setState`/`showMessage` ends it. */
	let trayContinuous = false;
	const sendTray = (): void => {
		const p = trayContinuous ? continuousPresentation() : presentationFor(trayState, trayLatched);
		void invoke('set_tray_state', { state: trayState, tooltip: p.trayTooltip, title: p.trayTitle })
			.catch((err) => console.warn('[Verba] set_tray_state failed:', err));
	};
	return {
		setState(state: DictationState, latched = false): void {
			const p = presentationFor(state, latched);
			trayState = state;
			trayLatched = latched;
			trayContinuous = false;
			sendTray();
			void invoke('set_hud_state', { state, label: p.hudLabel, icon: p.hudIcon, accent: p.hudAccent })
				.catch((err) => console.warn('[Verba] set_hud_state failed:', err));
		},
		showMessage(message: HudMessage): void {
			// The flow is done → tray returns to idle, while the HUD shows the
			// actionable message for its own lifetime (owned by the controller).
			trayState = 'idle';
			trayLatched = false;
			trayContinuous = false;
			sendTray();
			void invoke('set_hud_message', {
				label: t(message.labelKey),
				icon: message.icon,
				accent: accentForSeverity(message.severity),
			}).catch((err) => console.warn('[Verba] set_hud_message failed:', err));
		},
		/** Re-sends the tray text in the current language; the HUD follows at its next state. */
		refreshTray(): void {
			sendTray();
		},
		/** Only the HUD message; the tray keeps showing the running continuous dictation. */
		showHudMessage(message: HudMessage): void {
			void invoke('set_hud_message', {
				label: t(message.labelKey),
				icon: message.icon,
				accent: accentForSeverity(message.severity),
			}).catch((err) => console.warn('[Verba] set_hud_message failed:', err));
		},
		/**
		 * Only the HUD label of the processing state (VERBA-66): the tray keeps
		 * its state. Same non-activating `set_hud_state` path as `setState`.
		 */
		showCleanupProgress(chars: number): void {
			const p = presentationFor('processing');
			void invoke('set_hud_state', { state: 'processing', label: cleanupProgressLabel(chars), icon: p.hudIcon, accent: p.hudAccent })
				.catch((err) => console.warn('[Verba] set_hud_state failed:', err));
		},
		/**
		 * Only the HUD of a running continuous dictation (VERBA-71): the
		 * utterance in progress as its label; the tray keeps saying the session
		 * runs. Same non-activating, click-through `set_hud_state` path.
		 */
		showContinuousPreview(text: string): void {
			const p = continuousPresentation();
			void invoke('set_hud_state', { state: 'recording', label: text, icon: p.hudIcon, accent: p.hudAccent })
				.catch((err) => console.warn('[Verba] set_hud_state failed:', err));
		},
		/** HUD and tray for a running continuous dictation. */
		showContinuous(): void {
			const p = continuousPresentation();
			trayState = 'recording';
			trayLatched = false;
			trayContinuous = true;
			sendTray();
			void invoke('set_hud_state', { state: 'recording', label: p.hudLabel, icon: p.hudIcon, accent: p.hudAccent })
				.catch((err) => console.warn('[Verba] set_hud_state failed:', err));
		},
	};
}
