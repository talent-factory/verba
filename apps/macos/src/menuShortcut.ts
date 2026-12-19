import type { ShortcutsConfig } from '@verba/core';

/**
 * Host ports for the menu shortcut (VERBA-46). Kept free of `@tauri-apps/api`
 * so the binding stays testable; `main.ts` wires the real IPC/plugin calls.
 */
export interface MenuShortcutPorts {
	/** Hands the modifier-only combination to the native event tap (`null` = off). */
	setModifiers(modifiers: string[] | null): Promise<void>;
	/** Registers a classic shortcut; `onPress` fires on key down. */
	register(accelerator: string, onPress: () => void): Promise<void>;
	unregister(accelerator: string): Promise<void>;
	/** Opens the tray menu (returns at once). */
	openMenu(): Promise<void>;
	warn(message: string): void;
}

/**
 * Applies `shortcuts.openMenu` at startup and on every config change. A
 * modifier-only combination goes to the event tap; a classic shortcut is
 * registered with the global-shortcut plugin (only its own registration is
 * ever removed, never the dictation hotkey). Calls are serialized, so quick
 * successive config changes cannot interleave register/unregister.
 */
export class MenuShortcutBinding {
	private registered: string | null = null;
	private lastWarned: string | undefined;
	private queue: Promise<void> = Promise.resolve();

	constructor(private readonly ports: MenuShortcutPorts) {}

	apply(config: ShortcutsConfig): Promise<void> {
		this.queue = this.queue.then(() => this.applyNow(config));
		return this.queue;
	}

	private async applyNow({ openMenu, openMenuInvalid }: ShortcutsConfig): Promise<void> {
		// Warn once per rejected value, not on every tray-driven config change.
		if (openMenuInvalid !== undefined && openMenuInvalid !== this.lastWarned) {
			this.ports.warn(
				`Verba: shortcuts.openMenu ${openMenuInvalid} is not a valid shortcut — using Ctrl+Alt+M. `
				+ 'Use modifiers plus one key (e.g. "Ctrl+Alt+M"), at least two modifiers only (e.g. "Ctrl+Alt+Cmd"), or null to switch it off.',
			);
		}
		this.lastWarned = openMenuInvalid;

		const accelerator = openMenu?.kind === 'accelerator' ? openMenu.accelerator : null;
		if (accelerator !== this.registered) {
			if (this.registered !== null) {
				const previous = this.registered;
				this.registered = null;
				try {
					await this.ports.unregister(previous);
				} catch (err) {
					console.warn('[Verba] could not unregister the menu shortcut:', err);
				}
			}
			if (accelerator !== null) {
				try {
					await this.ports.register(accelerator, () => {
						this.ports.openMenu().catch((err: unknown) => console.warn('[Verba] could not open the tray menu:', err));
					});
					this.registered = accelerator;
				} catch (err) {
					console.error('[Verba] could not register the menu shortcut:', err);
					this.ports.warn(`Verba: could not register the menu shortcut ${accelerator} — another app may already use it.`);
				}
			}
		}

		const modifiers = openMenu?.kind === 'modifiers' ? openMenu.modifiers : null;
		try {
			await this.ports.setModifiers(modifiers);
		} catch (err) {
			console.error('[Verba] could not set the menu shortcut:', err);
			this.ports.warn('Verba: the menu shortcut could not be activated.');
		}
	}
}
