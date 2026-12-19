/** The discrete dictation-flow state that drives both visualization surfaces. */
export type DictationState = 'idle' | 'recording' | 'transcribing' | 'processing';

/** Everything the tray adapter and the HUD need to render a given state. */
export interface Presentation {
	hudVisible: boolean;
	hudIcon: string;
	hudLabel: string;
	hudAccent: string;
	trayTooltip: string;
	trayTitle: string;
}

const TABLE: Record<DictationState, Presentation> = {
	idle: {
		hudVisible: false, hudIcon: '', hudLabel: '', hudAccent: '',
		trayTooltip: 'Verba — bereit', trayTitle: '',
	},
	recording: {
		hudVisible: true, hudIcon: '🎙', hudLabel: 'Aufnahme …', hudAccent: '#e5484d',
		trayTooltip: 'Verba — Aufnahme', trayTitle: '●',
	},
	transcribing: {
		hudVisible: true, hudIcon: '⏺', hudLabel: 'Transkribiere …', hudAccent: '#f5a623',
		trayTooltip: 'Verba — Transkribiere', trayTitle: '…',
	},
	processing: {
		hudVisible: true, hudIcon: '⚙', hudLabel: 'Verarbeite mit Claude …', hudAccent: '#3b82f6',
		trayTooltip: 'Verba — Verarbeite', trayTitle: '…',
	},
};

/**
 * A latched recording (toggle tap or hotkey, VERBA-11) runs without a held key,
 * so the HUD and tray must say how it ends — unlike a held push-to-talk
 * recording, which ends on release.
 */
const LATCHED_RECORDING: Presentation = {
	...TABLE.recording,
	hudLabel: 'Aufnahme · Tippen stoppt',
	trayTooltip: 'Verba — Aufnahme (rechte ⌘/⌥ antippen stoppt, Esc verwirft)',
};

/**
 * Pure state → presentation mapping. The single source of the German copy.
 * `latched` only changes `'recording'`.
 */
export function presentationFor(state: DictationState, latched = false): Presentation {
	return state === 'recording' && latched ? LATCHED_RECORDING : TABLE[state];
}
