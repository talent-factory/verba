import type { MessageKey } from '../i18n';

/** Severity of an actionable HUD message. Drives the accent color. */
export type Severity = 'warn' | 'error';

/** A short, actionable message mirrored onto the HUD pill. */
export interface HudMessage {
	/** Text key (`i18n.ts`); resolved when shown, so a language switch applies at once (VERBA-50). */
	labelKey: MessageKey;
	severity: Severity;
	/** Intentionally an unconstrained string, not a union: `HUD_MESSAGES` below is the
	 * sole producer and already locks its literals via `as const satisfies` — narrowing
	 * the type here would just re-derive that constraint and over-model it. */
	icon: string;
}

/**
 * The actionable messages mirrored to the HUD; their texts live in
 * `src/locales/*.json` (VERBA-50). Icon is per-message (not per-severity): no-speech uses 🔇 while
 * the other error, delivery-failure, uses ⚠.
 */
export const HUD_MESSAGES = {
	secureInput: { labelKey: 'hud.secureInput', severity: 'warn', icon: '⚠' },
	noSpeech: { labelKey: 'hud.noSpeech', severity: 'error', icon: '🔇' },
	deliveryFailed: { labelKey: 'hud.deliveryFailed', severity: 'error', icon: '⚠' },
	cancelled: { labelKey: 'hud.cancelled', severity: 'warn', icon: '✕' },
	/** The cleanup failed over a selection: nothing was pasted (VERBA-89). */
	selectionKept: { labelKey: 'hud.selectionKept', severity: 'warn', icon: '⚠' },
	submitSkipped: { labelKey: 'hud.submitSkipped', severity: 'warn', icon: '↵' },
	offlineFallback: { labelKey: 'hud.offlineFallback', severity: 'warn', icon: '⇣' },
	/** Continuous dictation (VERBA-65): the start window was not in front, the text is on the clipboard. */
	continuousHeld: { labelKey: 'hud.continuousHeld', severity: 'warn', icon: '⧉' },
	// VERBA-15: only the simplified local cleanup ran.
	localCleanup: { labelKey: 'hud.localCleanup', severity: 'warn', icon: '◐' },
	cleanupOfflineFallback: { labelKey: 'hud.cleanupOfflineFallback', severity: 'warn', icon: '⇣' },
	offlineAllLocal: { labelKey: 'hud.offlineAllLocal', severity: 'warn', icon: '⇣' },
} as const satisfies Record<string, HudMessage>;

/** Accent color for a severity: warn = amber, error = red. */
export function accentForSeverity(severity: Severity): string {
	switch (severity) {
		case 'warn':
			return '#f5a623';
		case 'error':
			return '#e5484d';
		default: {
			// Exhaustiveness check: a future 3rd Severity fails to compile here
			// instead of silently falling through to the error color.
			const _exhaustive: never = severity;
			throw new Error(`accentForSeverity: unhandled severity ${String(_exhaustive)}`);
		}
	}
}
