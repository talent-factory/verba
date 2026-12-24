/**
 * Pure logic of the "Getting started" window (VERBA-10): which permission
 * rows to show and in which state. The DOM glue is `welcomeView.ts`; the grant
 * checks are passive and done in Rust (`welcome_status`), never a prompt.
 */
import type { MessageKey } from '../i18n';

/** Grants as reported by `welcome_status`. */
export interface WelcomeStatus {
	inputMonitoring: boolean;
	accessibility: boolean;
}

/** A System Settings pane `welcome_open_settings` accepts. */
export type Pane = 'microphone' | 'input-monitoring' | 'accessibility';

/** `askedOnUse`: no passive check exists (microphone); macOS asks on the first recording. */
export type RowState = 'granted' | 'missing' | 'askedOnUse' | 'unknown';

export interface PermissionRow {
	pane: Pane;
	title: MessageKey;
	text: MessageKey;
	state: RowState;
	/** Input Monitoring was granted while the window was open: the event tap sees it only after a restart. */
	restartNeeded: boolean;
}

export function isWelcomeStatus(v: unknown): v is WelcomeStatus {
	if (typeof v !== 'object' || v === null) { return false; }
	const o = v as Record<string, unknown>;
	return typeof o.inputMonitoring === 'boolean' && typeof o.accessibility === 'boolean';
}

function grantState(granted: boolean | undefined): RowState {
	if (granted === undefined) { return 'unknown'; }
	return granted ? 'granted' : 'missing';
}

/**
 * The three rows, in the order the user meets them. `firstStatus` is the
 * first status this window saw (`null` until one arrived); `status` the
 * latest (`null` if the last check failed).
 */
export function permissionRows(status: WelcomeStatus | null, firstStatus: WelcomeStatus | null): PermissionRow[] {
	const inputGrantedNow = status?.inputMonitoring === true && firstStatus?.inputMonitoring === false;
	return [
		{ pane: 'microphone', title: 'welcome.mic.title', text: 'welcome.mic.text', state: 'askedOnUse', restartNeeded: false },
		{
			pane: 'input-monitoring', title: 'welcome.input.title', text: 'welcome.input.text',
			state: grantState(status?.inputMonitoring), restartNeeded: inputGrantedNow,
		},
		{
			pane: 'accessibility', title: 'welcome.ax.title', text: 'welcome.ax.text',
			state: grantState(status?.accessibility), restartNeeded: false,
		},
	];
}

/** Text key of a row's status badge (`null` = no badge). */
export function stateLabel(state: RowState): MessageKey | null {
	switch (state) {
		case 'granted': return 'welcome.granted';
		case 'missing': return 'welcome.missing';
		case 'askedOnUse': return 'welcome.askedOnUse';
		case 'unknown': return null;
	}
}

/** Whether the row offers "Open Settings" (not for a grant that is already there). */
export function offersSettings(state: RowState): boolean {
	return state !== 'granted';
}
