import type { StartTarget } from './startTarget';

/** Whether a dictation should be inserted only, or inserted and submitted. */
export type Intent = 'insert' | 'submit';

/**
 * Result of the paste port (`TargetOutcome` in `dictation_target.rs`). In every
 * case but `'pasted'` and `'not-submitted'` nothing was pasted and the text is
 * on the clipboard:
 * - `'secure-input'`: Secure Event Input is on, the ⌘V would be swallowed;
 * - `'focus-changed'`: a Verba menu stayed open and would have received it (VERBA-46);
 * - `'target-lost'`: the start target is unknown, closed, did not come to the
 *   front or could not be verified (VERBA-97).
 */
export type PasteOutcome = 'pasted' | 'not-submitted' | 'secure-input' | 'focus-changed' | 'target-lost';

/**
 * How a transcript was delivered: {@link PasteOutcome} plus the router's own
 * decisions: `'herdr'` (sent to an agent pane and, on submit, submitted there),
 * `'pasted-no-submit'` (submit was requested on a non-agent surface: pasted,
 * Enter deliberately skipped — VERBA-58) and `'needs-accessibility'` (the paste
 * path was about to run but the permission is missing; nothing was delivered —
 * the caller should show the Accessibility onboarding instead).
 * `'not-submitted'`: the text landed, via herdr or paste, but Enter did not;
 * the user must press it.
 */
export type DeliveryOutcome = PasteOutcome | 'herdr' | 'pasted-no-submit' | 'needs-accessibility';

/** Injected primitives the router drives; wiring.ts supplies the Tauri-backed set. */
export interface DeliveryPorts {
	/**
	 * Types text into the herdr pane via `pane send-text`; submit → also sends
	 * Enter via `pane send-keys`. Resolves `'delivered'` when the text landed
	 * (Enter also succeeded, or submit wasn't requested), or
	 * `'delivered-not-submitted'` when the text landed but the Enter step
	 * failed. Rejects ONLY when herdr confirms no agent in the pane or send-text itself
	 * failed — i.e. nothing landed in the pane — which is the sole condition under which the caller may
	 * safely fall back to pasting (falling back after a successful send-text
	 * would double-deliver the text).
	 */
	herdrSend(paneId: string, text: string, submit: boolean): Promise<'delivered' | 'delivered-not-submitted'>;
	/**
	 * Clipboard + ⌘V paste into the target, plus Enter with `submit`. With
	 * `bringToFront` the target is brought to the front for it and the previous
	 * app gets the front back; without, it must be in front already.
	 */
	paste(text: string, targetId: number | null, options: { submit: boolean; bringToFront: boolean }): Promise<PasteOutcome>;
	/**
	 * Whether the app currently holds macOS Accessibility permission. Only
	 * consulted by the paste path — herdr delivery shells out to the `herdr`
	 * CLI and needs no Accessibility permission at all, so this must never be
	 * checked before the herdr branch has had its chance.
	 */
	hasAccessibility(): Promise<boolean>;
}

/**
 * Routes a finished transcript to the target its recording started in:
 * - an agent pane with a pane id → herdr, by that id (whatever is in front;
 *   submit sends Enter itself);
 * - anything else → clipboard paste; Enter only follows on an agent surface,
 *   never in Notes/editors.
 *
 * Returns how the text was delivered so the caller can notify appropriately; a
 * `'pasted'` outcome must never be reported to the user as "sent".
 *
 * The paste fallback runs ONLY when nothing was delivered to the pane: a
 * `herdrSend` that typed the text and only failed at the Enter resolves
 * `'delivered-not-submitted'` instead of rejecting, so the text is never
 * delivered twice.
 */
export async function deliver(
	text: string, intent: Intent, target: StartTarget | null, ports: DeliveryPorts, bringToFront = true,
): Promise<DeliveryOutcome> {
	const submit = intent === 'submit';
	const isAgent = target?.class === 'agent';

	if (target?.class === 'agent' && target.paneId) {
		try {
			const r = await ports.herdrSend(target.paneId, text, submit);
			return r === 'delivered-not-submitted' ? 'not-submitted' : 'herdr';
		} catch (err) {
			// Nothing landed in the pane → safe to fall through to paste.
			console.warn('[Verba] herdr delivery failed, falling back to paste:', err);
		}
	}

	// Accessibility is required only for the paste path; herdr, above, already
	// returned and is never blocked by a missing permission.
	if (!(await ports.hasAccessibility())) {
		return 'needs-accessibility';
	}

	// May throw → genuine failure, propagates.
	const outcome = await ports.paste(text, target?.id ?? null, { submit: submit && isAgent, bringToFront });
	return outcome === 'pasted' && submit && !isAgent ? 'pasted-no-submit' : outcome;
}
