/**
 * Shapes exchanged with the native history store (`history.rs`,
 * `history_cmd.rs`; camelCase over IPC). Field names match the VS Code
 * `HistoryRecord` where the meaning is the same (`rawTranscript`,
 * `cleanedText`, `templateName`, `timestamp`).
 */

/** How the cleanup step ended for a dictation. */
export type CleanupStatus = 'cleaned' | 'raw-fallback' | 'skipped';

/**
 * How the text reached the user. `shown` = it ended up in the Verba window
 * (missing Accessibility, focus lost after a key prompt); `failed` = delivery
 * threw. Secure-Input outcomes are never recorded (they often mean a password
 * field).
 */
export type HistoryDelivery = 'pasted' | 'herdr' | 'not-submitted' | 'shown' | 'failed';

/** The app in front at stop (`frontmost_app_info`): only its `secureInput` counts, the entry names the start target (VERBA-97). */
export interface TargetApp {
	/** `null` if Verba itself or an app without a bundle id was in front. */
	bundleId: string | null;
	name: string | null;
	/** Secure Event Input was on when the app was read (often a password field). */
	secureInput: boolean;
}

/** A new entry as the controller reports it (→ `history_insert`). */
export interface HistoryEntryInput {
	createdAt: number;
	rawTranscript: string;
	cleanedText: string;
	templateName: string | null;
	cleanupStatus: CleanupStatus;
	delivery: HistoryDelivery;
	intent: 'insert' | 'submit';
	targetBundleId: string | null;
	targetAppName: string | null;
	detectedLanguage: string | null;
}

/** A stored entry (← `history_search`). */
export interface HistoryEntry {
	id: number;
	timestamp: number;
	rawTranscript: string;
	cleanedText: string;
	templateName: string | null;
	cleanupStatus: CleanupStatus;
	delivery: HistoryDelivery;
	intent: 'insert' | 'submit';
	targetBundleId: string | null;
	targetAppName: string | null;
	detectedLanguage: string | null;
	hasAudio: boolean;
}

/** Outcome of `history_reinsert`. */
export type ReinsertOutcome = 'pasted' | 'secure-input' | 'paste-failed' | 'copied' | 'needs-accessibility' | 'focus-lost';
