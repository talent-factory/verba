import type { Notifier } from '@verba/core';
import {
	isPermissionGranted,
	requestPermission,
	sendNotification,
} from '@tauri-apps/plugin-notification';

/** Shows one native notification banner. Injectable for tests. */
export type BannerSender = (options: { title: string; body: string }) => void;

/**
 * macOS implementation of the core {@link Notifier} seam, backed by native
 * notifications (Tauri notification plugin). All methods are best-effort and
 * never throw — the core treats notifications as non-critical side effects.
 *
 * Only `warn` and `error` show a banner: they are the messages the user has
 * to act on. `info` (success and progress such as "pasted.", "sent.",
 * "recording…") is logged only, because the HUD already shows that state and
 * a banner after every dictation is noise (VERBA-52).
 */
export class TauriNotifier implements Notifier {
	constructor(private readonly showBanner: BannerSender = sendNotification) {}

	/**
	 * Requests notification permission once; call during app startup. Callers
	 * don't need to await this before calling `warn`/`error` — `send` always
	 * attempts the native call regardless of whether this has resolved yet, so
	 * an error occurring before permission is granted still reaches the OS
	 * notification API (and is a no-op there) rather than being silently
	 * downgraded to a console-only warning.
	 */
	async init(): Promise<void> {
		try {
			const granted = await isPermissionGranted();
			if (!granted) {
				await requestPermission();
			}
		} catch (err) {
			console.warn('[Verba] Notification permission request failed:', err);
		}
	}

	warn(message: string): void {
		this.send('Verba', message);
	}

	/** Log only, no banner (VERBA-52): the HUD shows success and progress. */
	info(message: string): void {
		console.info(`[Verba] ${message}`);
	}

	error(message: string): void {
		this.send('Verba', message);
	}

	private send(title: string, body: string): void {
		try {
			this.showBanner({ title, body });
		} catch (err) {
			console.warn('[Verba] Failed to show notification:', err);
		}
	}
}
