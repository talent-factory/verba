import { PLAIN_CLEANUP_TEMPLATE_NAME, type Template } from '@verba/core';
import { resolveOptIn } from './config/optIn';
import { t } from './i18n';

/**
 * Selected text as cleanup context (VERBA-89): the text marked when a
 * dictation starts (`selection.rs`) goes to the cleanup as `<selection>`, and
 * ⌘V then replaces it with the result. It never reaches the transcription,
 * the history or a log.
 */

/** Outcome of reading the selection; mirrors `Selection` in `selection.rs`, plus `off` (not opted in). */
export type SelectionCapture =
	| { kind: 'text'; text: string }
	| { kind: 'none' | 'too-long' | 'withheld' | 'off' };

export const NO_SELECTION: SelectionCapture = { kind: 'none' };

/**
 * `cleanup.selectionContext` (macOS only). Opt-in like the context hints
 * (VERBA-73): text from any app would go to Anthropic with every dictation
 * that happens to start over a selection.
 */
export function resolveSelectionContext(config: Record<string, unknown>): boolean {
	return resolveOptIn(config, 'cleanup', 'selectionContext', 'selected text as context');
}

/** Whether a template works on the selection (as VS Code decides it): its prompt names `<selection>`. */
export function needsSelection(template: Pick<Template, 'prompt'>): boolean {
	return template.prompt.includes('<selection>');
}

/** What the selection rules read and write of the controller's `CleanupMeta`. */
export interface SelectionMeta {
	/** This dictation's selection; unset where none is read (continuous dictation). */
	selection?: SelectionCapture;
	/** A failed cleanup must not deliver the raw transcript: it would replace the selection. */
	protectSelection?: boolean;
}

/**
 * Applies the chosen template to a dictation's selection, before anything is
 * sent. Only *Freitext* may fall back to the raw transcript over a selection:
 * there the dictation is the replacement; elsewhere it is an instruction or a
 * description. Throws when the template needs a selection and there is none —
 * text may still be marked (an app that does not expose it), so the
 * transcript is not pasted then either.
 */
export function applySelectionRules(template: Pick<Template, 'name' | 'prompt'>, meta: SelectionMeta): void {
	const { selection } = meta;
	if (!selection) { return; }
	const needed = needsSelection(template);
	meta.protectSelection = needed || (selection.kind === 'text' && template.name !== PLAIN_CLEANUP_TEMPLATE_NAME);
	if (!needed || selection.kind === 'text') { return; }
	const reason = {
		none: 'error.selectionNone',
		'too-long': 'error.selectionTooLong',
		withheld: 'error.selectionWithheld',
		off: 'error.selectionOff',
	} as const;
	throw new Error(t(reason[selection.kind], { template: template.name }));
}
