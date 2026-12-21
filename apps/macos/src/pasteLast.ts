import type { ShortcutsConfig } from '@verba/core';
import { t } from './i18n';

/**
 * Host ports for "paste last dictation" (VERBA-69). Kept free of
 * `@tauri-apps/api` so the logic stays testable; `main.ts` wires the real
 * IPC/plugin calls.
 */
export interface PasteLastPorts {
	/** Registers a classic shortcut; `onPress` fires on key down. */
	register(accelerator: string, onPress: () => void): Promise<void>;
	unregister(accelerator: string): Promise<void>;
	/** A dictation (single or continuous) is recording, starting or in flight. */
	dictationBusy(): boolean;
	/** `history.enabled` (macOS-only key, read per press). */
	historyEnabled(): boolean;
	/**
	 * The native `history_paste_last` command: looks up the newest entry,
	 * checks Accessibility/modifiers/Secure Input, pastes and reports every
	 * failure by a native notification (paste_last.rs).
	 */
	pasteLast(): Promise<unknown>;
	warn(message: string): void;
}

/**
 * Binds `shortcuts.pasteLast` (applied at startup and on every config change)
 * and runs a press — from the shortcut or the tray entry. Only its own
 * registration is ever removed. Calls are serialized like the menu shortcut's.
 */
export class PasteLastBinding {
	private registered: string | null = null;
	private lastWarned: string | undefined;
	private queue: Promise<void> = Promise.resolve();

	constructor(private readonly ports: PasteLastPorts) {}

	apply(config: ShortcutsConfig): Promise<void> {
		this.queue = this.queue.then(() => this.applyNow(config));
		return this.queue;
	}

	/**
	 * One press: ignored while a dictation runs (its own paste comes next);
	 * with the history switched off a notice instead of an old entry.
	 * Everything else is decided natively.
	 */
	async press(): Promise<void> {
		if (this.ports.dictationBusy()) { return; }
		if (!this.ports.historyEnabled()) {
			this.ports.warn(t('notify.pasteLastHistoryOff'));
			return;
		}
		try {
			await this.ports.pasteLast();
		} catch (err) {
			console.warn('[Verba] could not paste the last dictation:', err);
		}
	}

	private async applyNow({ pasteLast, pasteLastInvalid }: ShortcutsConfig): Promise<void> {
		// Warn once per rejected value, not on every tray-driven config change.
		if (pasteLastInvalid !== undefined && pasteLastInvalid !== this.lastWarned) {
			this.ports.warn(t('notify.pasteLastInvalid', { value: pasteLastInvalid }));
		}
		this.lastWarned = pasteLastInvalid;

		if (pasteLast === this.registered) { return; }
		if (this.registered !== null) {
			const previous = this.registered;
			this.registered = null;
			try {
				await this.ports.unregister(previous);
			} catch (err) {
				console.warn('[Verba] could not unregister the paste-last shortcut:', err);
			}
		}
		if (pasteLast !== null) {
			try {
				await this.ports.register(pasteLast, () => { void this.press(); });
				this.registered = pasteLast;
			} catch (err) {
				console.error('[Verba] could not register the paste-last shortcut:', err);
				this.ports.warn(t('notify.pasteLastTaken', { accelerator: pasteLast }));
			}
		}
	}
}
