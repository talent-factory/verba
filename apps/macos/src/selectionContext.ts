import { PLAIN_CLEANUP_TEMPLATE_NAME, type PipelineContext, type ResolvedConfig, type Template } from '@verba/core';
import { resolveOptIn } from './config/optIn';
import { t } from './i18n';

/**
 * Selected text as cleanup context (VERBA-89): the text marked when a
 * dictation starts (`selection.rs`) goes to the cleanup as `<selection>`, and
 * ⌘V then replaces it with the result. It never reaches the transcription,
 * the history or a log.
 *
 * Many apps do not report their selection. With `cleanup.selectionCopyFallback`
 * it is then copied by ⌘C once the recording has stopped (VERBA-98,
 * `selection_copy.rs`).
 */

/** Outcome of reading the selection; mirrors `Selection` in `selection.rs`, plus `off` (not opted in). */
export type SelectionCapture =
	/** `pid`: the app the text is from. */
	| { kind: 'text'; text: string; pid: number }
	/** `whole-line`, `clipboard-in-use` and `not-copied`: only by ⌘C, see {@link SelectionPort.copy}. */
	| { kind: 'none' | 'too-long' | 'whole-line' | 'clipboard-in-use' | 'not-copied' | 'withheld' | 'unreadable' | 'terminal' | 'no-permission' | 'off' };

/** For a read that failed or stalled: text may be marked all the same. */
export const UNREADABLE_SELECTION: SelectionCapture = { kind: 'unreadable' };

/**
 * `cleanup.selectionContext` (macOS only). Opt-in like the context hints
 * (VERBA-73): text from any app would go to Anthropic with every dictation
 * that happens to start over a selection.
 */
export function resolveSelectionContext(config: Record<string, unknown>): boolean {
	return resolveOptIn(config, 'cleanup', 'selectionContext', 'selected text as context');
}

/**
 * `cleanup.selectionCopyFallback` (macOS only, VERBA-98). An opt-in of its own:
 * clipboard managers and other devices see the copied text. Without
 * `selectionContext` it does nothing.
 */
export function resolveSelectionCopyFallback(config: Record<string, unknown>): boolean {
	return resolveOptIn(config, 'cleanup', 'selectionCopyFallback', 'copying the selected text');
}

/** Whether a template works on the selection (as VS Code decides it): its prompt names `<selection>`. */
export function needsSelection(template: Pick<Template, 'prompt'>): boolean {
	return template.prompt.includes('<selection>');
}

/** The controller's `selection` port; reads nothing unless `cleanup.selectionContext` is on. */
export interface SelectionPort {
	/** What the app in front, or the one with `pid`, reports as selected. */
	capture(pid?: number): Promise<SelectionCapture>;
	/** Whether the active template works on the selection. */
	required(): boolean;
	/** Whether {@link copy} should run after `capture` gave `selection`. */
	needsCopy(selection: SelectionCapture): boolean;
	/** The selection of the start target by ⌘C; the clipboard is put back. */
	copy(targetId: number): Promise<SelectionCapture>;
}

export function createSelectionPort(
	invoke: <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>,
	config: () => Pick<ResolvedConfig, 'terminalApps' | 'activeTemplate'> & { selectionContext: boolean; selectionCopyFallback: boolean },
): SelectionPort {
	const required = (): boolean => needsSelection(config().activeTemplate);
	return {
		capture: async (pid) => {
			const { selectionContext, terminalApps } = config();
			return selectionContext ? invoke<SelectionCapture>('selected_text', { terminalApps, ...(pid !== undefined && { pid }) }) : { kind: 'off' };
		},
		required,
		// An empty selection counts too: some apps report one whatever is marked.
		needsCopy: ({ kind }) => {
			const { selectionContext, selectionCopyFallback } = config();
			return selectionContext && selectionCopyFallback && required() && (kind === 'none' || kind === 'unreadable');
		},
		copy: (targetId) => invoke<SelectionCapture>('copy_selected_text', { terminalApps: config().terminalApps, targetId }),
	};
}

/** What the selection rules read and write of the controller's `CleanupMeta`. */
export interface SelectionMeta {
	/** This dictation's selection; unset where none is read (continuous dictation). */
	selection?: SelectionCapture;
	/** A failed cleanup must not deliver the raw transcript: it would replace the selection. */
	protectSelection?: boolean;
	/** The template transforms the selection: see {@link restoreOuterWhitespace}. */
	transformsSelection?: boolean;
}

/**
 * Whether the raw transcript of a failed cleanup must not be pasted: text is
 * or may be marked, or the template needed some (an app may not expose its
 * selection). Without the Accessibility permission nothing is pasted anyway,
 * and the delivery then explains how to grant it.
 */
function protects(selection: SelectionCapture, needed: boolean): boolean {
	if (selection.kind === 'no-permission') { return false; }
	return needed || ['text', 'too-long', 'whole-line', 'clipboard-in-use', 'not-copied', 'withheld', 'unreadable'].includes(selection.kind);
}

/**
 * {@link protects} while the template is not chosen yet (the cleanup key is
 * missing). A terminal may hold an agent pane, which gets its own template
 * and where nothing can be overwritten; with the feature off that is unknown.
 */
export function protectsBeforeTemplate(selection: SelectionCapture, required: boolean): boolean {
	return protects(selection, required && selection.kind !== 'terminal' && selection.kind !== 'off');
}

/**
 * The selection as it counts for the app the result goes to. Text marked in
 * another app is dropped: the user switched just as the recording started
 * (selection and start target are read separately), and what a mail or
 * web page says must not end up in the prompt for an agent pane. An unknown app
 * counts as another one. In the target app something may be marked; an agent pane
 * holds nothing that could be replaced.
 */
export function selectionForTarget(selection: SelectionCapture | undefined, target: { class: string; pid?: number }): SelectionCapture | undefined {
	if (selection?.kind !== 'text' || selection.pid === target.pid) { return selection; }
	return target.class === 'agent' ? { kind: 'terminal' } : UNREADABLE_SELECTION;
}

/**
 * Applies the chosen template to a dictation's selection, before anything is
 * sent. Throws when the template needs a selection and there is none.
 */
export function applySelectionRules(template: Pick<Template, 'name' | 'prompt'>, meta: SelectionMeta): void {
	const { selection } = meta;
	if (!selection) { return; }
	const needed = needsSelection(template);
	meta.protectSelection = protects(selection, needed);
	if (needed && selection.kind === 'text') { meta.transformsSelection = true; }
	if (!needed || selection.kind === 'text') { return; }
	const reason = {
		none: 'error.selectionNone',
		unreadable: 'error.selectionNone',
		terminal: 'error.selectionNone',
		'too-long': 'error.selectionTooLong',
		'whole-line': 'error.selectionWholeLine',
		'clipboard-in-use': 'error.selectionClipboardInUse',
		'not-copied': 'error.selectionNotCopied',
		withheld: 'error.selectionWithheld',
		'no-permission': 'error.selectionNoPermission',
		off: 'error.selectionOff',
	} as const;
	throw new Error(t(reason[selection.kind], { template: template.name }));
}

/**
 * The cleanup context for the chosen template. Freitext only replaces the
 * selection, so its text is not sent (unless the user's own prompt names it); nor is
 * one {@link selectionForTarget} dropped;
 * core still has to refuse an empty or partial answer wherever text may be marked.
 */
export function withSelectionRules(
	context: PipelineContext | undefined, template: Pick<Template, 'name' | 'prompt'>, meta: SelectionMeta | undefined,
): PipelineContext {
	const { selectedText, ...rest } = context ?? {};
	const dropped = meta?.selection !== undefined && meta.selection.kind !== 'text';
	const unused = dropped || (template.name === PLAIN_CLEANUP_TEMPLATE_NAME && !needsSelection(template));
	return {
		...rest,
		...(selectedText !== undefined && !unused && { selectedText }),
		...(meta?.protectSelection && { mayReplaceSelection: true }),
	};
}

/**
 * Gives a transformed selection its outer whitespace back: models drop it, and
 * without a marked line break the next paragraph would join the result. Only
 * when `now`, read right before the delivery, is still the same text: a line
 * break pasted into a terminal could run a command.
 */
export function restoreOuterWhitespace(answer: string, selection: SelectionCapture, now: SelectionCapture): string {
	if (selection.kind !== 'text' || now.kind !== 'text' || now.text !== selection.text) { return answer; }
	const lead = /^\s/.test(answer) ? '' : /^\s*/.exec(selection.text)![0];
	const trail = /\s$/.test(answer) ? '' : /\s*$/.exec(selection.text)![0];
	return lead + answer + trail;
}
