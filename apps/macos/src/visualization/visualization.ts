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
	showTemplate(name: string): void;
	showContinuousPreview(text: string): void;
} {
	// The tray's last state, so a language switch (VERBA-50) can re-send its text.
	let trayState: DictationState = 'idle';
	let trayLatched = false;
	/** A continuous dictation runs (VERBA-65); a `setState`/`showMessage` ends it. */
	let trayContinuous = false;
	/** The running dictation's template (VERBA-88); forgotten once it ends. */
	let template: string | null = null;
	const sendTray = (): void => {
		const p = trayContinuous ? continuousPresentation() : presentationFor(trayState, trayLatched, template);
		void invoke('set_tray_state', { state: trayState, tooltip: p.trayTooltip, title: p.trayTitle })
			.catch((err) => console.warn('[Verba] set_tray_state failed:', err));
	};
	return {
		setState(state: DictationState, latched = false): void {
			if (state === 'idle') { template = null; }
			const p = presentationFor(state, latched, template);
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
			template = null;
			trayContinuous = false;
			sendTray();
			void invoke('set_hud_message', {
				label: t(message.labelKey),
				icon: message.icon,
				accent: accentForSeverity(message.severity),
			}).catch((err) => console.warn('[Verba] set_hud_message failed:', err));
		},
		/**
		 * Names the template chosen for the running dictation (VERBA-88): in the
		 * tray tooltip, and on the HUD while recording. Later the HUD label is
		 * the progress (VERBA-66), so only the tray changes. Ignored while idle.
		 */
		showTemplate(name: string): void {
			if (trayState === 'idle' || trayContinuous) { return; }
			template = name;
			sendTray();
			if (trayState !== 'recording') { return; }
			const p = presentationFor(trayState, trayLatched, template);
			void invoke('set_hud_state', { state: trayState, label: p.hudLabel, icon: p.hudIcon, accent: p.hudAccent })
				.catch((err) => console.warn('[Verba] set_hud_state failed:', err));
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
			template = null;
			sendTray();
			void invoke('set_hud_state', { state: 'recording', label: p.hudLabel, icon: p.hudIcon, accent: p.hudAccent })
				.catch((err) => console.warn('[Verba] set_hud_state failed:', err));
		},
	};
}
