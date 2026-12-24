import { t } from '../i18n';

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

/**
 * True while `cleanup.provider` is `local` (VERBA-15): the HUD then says the
 * transcript is processed locally, and the idle tooltip carries the
 * "simplified local cleanup" hint permanently. Set by `wiring.ts` on startup
 * and every config change.
 */
let localCleanupActive = false;

export function setLocalCleanupActive(active: boolean): void {
	localCleanupActive = active;
}

/** Colors, icons and the text keys per state; texts are resolved per call (VERBA-50). */
function table(state: DictationState): Presentation {
	switch (state) {
		case 'idle': return {
			hudVisible: false, hudIcon: '', hudLabel: '', hudAccent: '',
			trayTooltip: localCleanupActive ? `${t('state.idle.tooltip')} · ${t('tray.localCleanupHint')}` : t('state.idle.tooltip'),
			trayTitle: '',
		};
		case 'recording': return {
			hudVisible: true, hudIcon: '🎙', hudLabel: t('state.recording.hud'), hudAccent: '#e5484d',
			trayTooltip: t('state.recording.tooltip'), trayTitle: '●',
		};
		case 'transcribing': return {
			hudVisible: true, hudIcon: '⏺', hudLabel: t('state.transcribing.hud'), hudAccent: '#f5a623',
			trayTooltip: t('state.transcribing.tooltip'), trayTitle: '…',
		};
		case 'processing': return {
			hudVisible: true, hudIcon: '⚙', hudLabel: t(localCleanupActive ? 'state.processingLocal.hud' : 'state.processing.hud'), hudAccent: '#3b82f6',
			trayTooltip: t('state.processing.tooltip'), trayTitle: '…',
		};
	}
}

/**
 * A latched recording (toggle tap or hotkey, VERBA-11) runs without a held key,
 * so the HUD and tray must say how it ends — unlike a held push-to-talk
 * recording, which ends on release.
 */
function latchedRecording(): Presentation {
	return {
		...table('recording'),
		hudLabel: t('state.recordingLatched.hud'),
		trayTooltip: t('state.recordingLatched.tooltip'),
	};
}

/** `name` cut to `max` characters, with a trailing "…". */
function shorten(name: string, max: number): string {
	const chars = [...name];
	return chars.length <= max ? name : `${chars.slice(0, max - 1).join('').trimEnd()}…`;
}

/** Template-name budgets for the recording label: the pill fits about 28 characters. */
const TEMPLATE_CHARS_HELD = 17;
/** Shorter: the hint how to stop must stay readable behind the name. */
const TEMPLATE_CHARS_LATCHED = 12;

/**
 * Pure state → presentation mapping in the active interface language
 * (`i18n.ts`). `latched` only changes `'recording'`. `template` (VERBA-88):
 * the chosen template, named in full in the tooltip of every busy state and
 * shortened in the HUD while recording.
 */
export function presentationFor(state: DictationState, latched = false, template: string | null = null): Presentation {
	const p = state === 'recording' && latched ? latchedRecording() : table(state);
	if (template === null || state === 'idle') { return p; }
	const trayTooltip = `${p.trayTooltip} · ${t('state.template.tooltip', { template })}`;
	if (state !== 'recording') { return { ...p, trayTooltip }; }
	const hudLabel = latched
		? t('state.recordingLatched.hudTemplate', { template: shorten(template, TEMPLATE_CHARS_LATCHED) })
		: t('state.recording.hudTemplate', { template: shorten(template, TEMPLATE_CHARS_HELD) });
	return { ...p, trayTooltip, hudLabel };
}

/**
 * The HUD label while Claude's answer streams in (VERBA-66): the base
 * "processing" label plus the characters received so far, so a long cleanup
 * visibly moves instead of looking stuck. `0` = no count yet → base label.
 */
export function cleanupProgressLabel(chars: number): string {
	return chars > 0 ? t('state.processing.hudProgress', { count: chars }) : table('processing').hudLabel;
}

/** A running continuous dictation (VERBA-65): recording colors, and how it ends. */
export function continuousPresentation(): Presentation {
	return {
		...table('recording'),
		hudLabel: t('state.continuous.hud'),
		trayTooltip: t('state.continuous.tooltip'),
	};
}
