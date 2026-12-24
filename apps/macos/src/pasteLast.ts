import type { ShortcutsConfig } from '@verba/core';
import { t } from './i18n';
import type { MenuShortcutBinding } from './menuShortcut';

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
	private lastTaken: string | undefined;
	private queue: Promise<void> = Promise.resolve();

	constructor(private readonly ports: PasteLastPorts) {}

	apply(config: ShortcutsConfig): Promise<void> {
		this.queue = this.queue.then(() => this.applyNow(config));
		return this.queue;
	}

	/**
	 * Frees its own accelerator if `config` no longer uses it, without
	 * registering anything. Run before the menu shortcut applies the same
	 * config, so a key that moves from `pasteLast` to `openMenu` is free
	 * by then (both bindings use the same global-shortcut plugin).
	 */
	release(config: ShortcutsConfig): Promise<void> {
		this.queue = this.queue.then(() => this.unregisterUnless(config.pasteLast));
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
			// The default is off when the menu shortcut took Ctrl+Alt+V.
			this.ports.warn(t(pasteLast === null ? 'notify.pasteLastInvalidOff' : 'notify.pasteLastInvalid', { value: pasteLastInvalid }));
		}
		this.lastWarned = pasteLastInvalid;

		if (pasteLast === this.registered) { return; }
		await this.unregisterUnless(pasteLast);
		if (pasteLast !== null) {
			try {
				await this.ports.register(pasteLast, () => { void this.press(); });
				this.registered = pasteLast;
				this.lastTaken = undefined;
			} catch (err) {
				console.error('[Verba] could not register the paste-last shortcut:', err);
				// Once per accelerator: every tray change re-applies the config.
				if (this.lastTaken !== pasteLast) {
					this.ports.warn(t('notify.pasteLastTaken', { accelerator: pasteLast }));
				}
				this.lastTaken = pasteLast;
			}
		}
	}

	private async unregisterUnless(keep: string | null): Promise<void> {
		if (this.registered === null || this.registered === keep) { return; }
		const previous = this.registered;
		this.registered = null;
		try {
			await this.ports.unregister(previous);
		} catch (err) {
			console.warn('[Verba] could not unregister the paste-last shortcut:', err);
		}
	}
}

/**
 * Applies `shortcuts.*` to both bindings, which share the global-shortcut
 * plugin. A key may move from one to the other in one config change, so
 * paste-last frees its key first, then the menu applies (its own unregister
 * before its register), then paste-last registers.
 */
export async function applyShortcutBindings(
	config: ShortcutsConfig,
	menu: Pick<MenuShortcutBinding, 'apply'>,
	pasteLast: PasteLastBinding,
): Promise<void> {
	await pasteLast.release(config);
	await menu.apply(config);
	await pasteLast.apply(config);
}
