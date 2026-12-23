/**
 * Where a dictation goes: fixed when its recording starts (VERBA-97), so
 * switching the editor or terminal meanwhile never redirects the text.
 *
 * Free of the `vscode` module (host calls are injected) so it is unit-testable.
 */
import { insertText } from './insertText';
import type { PreEditSelection } from './undoManager';

export interface Pos {
	readonly line: number;
	readonly character: number;
}

export interface Span {
	readonly start: Pos;
	readonly end: Pos;
}

/** One entry of a `TextDocumentChangeEvent`: `range` before the change, replaced by `text`. */
export interface TextChange {
	readonly range: Span;
	readonly text: string;
}

export interface TargetSelection extends Span {
	readonly active: Pos;
	readonly isEmpty: boolean;
}

export interface TargetDocument {
	readonly uri: { toString(): string };
	readonly languageId: string;
	getText(range?: Span): string;
}

export interface TargetEditBuilder {
	insert(position: unknown, value: string): void;
	replace(location: unknown, value: string): void;
}

export interface TargetEditor<D extends TargetDocument = TargetDocument> {
	readonly document: D;
	readonly selections: readonly TargetSelection[];
	edit(callback: (builder: TargetEditBuilder) => void): Thenable<boolean>;
}

export interface TargetTerminal {
	/** Set once the terminal is closed. */
	readonly exitStatus: unknown;
	sendText(text: string, addNewline?: boolean): void;
}

/** The parts of the VS Code API the target needs. */
export interface TargetHost<D extends TargetDocument, T extends TargetTerminal> {
	activeEditor(): TargetEditor<D> | undefined;
	activeTerminal(): T | undefined;
	visibleEditors(): readonly TargetEditor<D>[];
	/** Whether the user still has the document open: `isClosed` is set only some time after its tab closed. */
	isOpen(document: D): boolean;
	/** Edits an open document that no visible editor shows (`WorkspaceEdit`). */
	editInBackground(document: D, callback: (builder: TargetEditBuilder) => void): Thenable<boolean>;
	/** A real `vscode.Selection`: the edit builder does not accept look-alikes. */
	createSelection(start: Pos, end: Pos): TargetSelection;
}

/** `unreachable`: nothing was inserted anywhere; the caller keeps the text. */
export type TargetInsertion<D, T> =
	| { status: 'inserted'; target: 'editor'; document: D; replaced: PreEditSelection[] }
	| { status: 'inserted'; target: 'terminal'; terminal: T }
	| { status: 'unreachable'; reason: string };

type Place<D extends TargetDocument, T extends TargetTerminal> =
	| { kind: 'editor'; editor: TargetEditor<D>; document: D }
	| { kind: 'terminal'; terminal: T }
	| { kind: 'none' };

export class DictationTarget<D extends TargetDocument, T extends TargetTerminal> {
	private spans: Span[];
	/** The texts selected at the start: the answer may be based on them. */
	private readonly selected: ReadonlySet<string>;

	private constructor(
		private readonly host: TargetHost<D, T>,
		private readonly place: Place<D, T>,
	) {
		this.spans = place.kind === 'editor' ? place.editor.selections.map(({ start, end }) => ({ start, end })) : [];
		this.selected = new Set(place.kind === 'editor' ? place.editor.selections.map((s) => place.document.getText(s)) : []);
	}

	/** Fixes the target now, by the priority `insertText` uses. */
	static capture<D extends TargetDocument, T extends TargetTerminal>(
		host: TargetHost<D, T>,
		preferTerminal: boolean,
	): DictationTarget<D, T> {
		const editor = host.activeEditor();
		const terminal = host.activeTerminal();
		if (terminal && (preferTerminal || !editor)) {
			return new DictationTarget(host, { kind: 'terminal', terminal });
		}
		return new DictationTarget(host, editor ? { kind: 'editor', editor, document: editor.document } : { kind: 'none' });
	}

	/** The start document's language; `undefined` for a terminal. */
	get languageId(): string | undefined {
		return this.place.kind === 'editor' ? this.place.document.languageId : undefined;
	}

	/** Whether the next {@link insert} replaces text that is still selected. */
	get replacesSelection(): boolean {
		return this.spans.some((span) => compare(span.start, span.end) !== 0);
	}

	/**
	 * Keeps the positions valid while the document changes (`onDidChangeTextDocument`).
	 * The target's own insertions arrive here too, which puts the next utterance
	 * of a continuous dictation behind the previous one.
	 */
	documentChanged(document: unknown, changes: readonly TextChange[]): void {
		if (this.place.kind !== 'editor' || this.place.document !== document) { return; }
		// All ranges refer to the text before the event: from the end backwards,
		// no change moves the range of one still to come.
		const backwards = [...changes].sort((a, b) => compare(b.range.start, a.range.start));
		for (const change of backwards) {
			this.spans = this.spans.map((span) => moveSpan(span, change));
		}
	}

	/** Inserts at the start position (replacing what was selected there), never anywhere else. */
	async insert(text: string, executeCommand: boolean): Promise<TargetInsertion<D, T>> {
		const place = this.place;
		if (place.kind === 'none') {
			return { status: 'unreachable', reason: 'no editor or terminal was open when the recording started' };
		}
		if (place.kind === 'terminal') {
			if (place.terminal.exitStatus !== undefined) {
				return { status: 'unreachable', reason: 'the terminal was closed' };
			}
			try {
				await insertText(text, undefined, place.terminal, executeCommand, true);
			} catch (err: unknown) {
				console.warn('[Verba] Sending to the start terminal failed:', err);
				return { status: 'unreachable', reason: 'the terminal did not take the text' };
			}
			return { status: 'inserted', target: 'terminal', terminal: place.terminal };
		}

		const { document } = place;
		if (!this.host.isOpen(document)) {
			return { status: 'unreachable', reason: 'the file was closed' };
		}
		const selections = this.distinctSpans().map((s) => this.host.createSelection(s.start, s.end));
		const replaced = selections.map((s) => ({
			startLine: s.start.line,
			startCharacter: s.start.character,
			endLine: s.end.line,
			endCharacter: s.end.character,
			isEmpty: s.isEmpty,
			originalText: s.isEmpty ? '' : document.getText(s),
		}));
		if (replaced.some((s) => !s.isEmpty && !this.selected.has(s.originalText))) {
			return { status: 'unreachable', reason: 'the selected text was changed meanwhile' };
		}
		// A hidden editor object cannot edit any more, and coming back to its tab
		// creates a new one.
		const visible = this.host.visibleEditors();
		const editor = visible.find((e) => e === place.editor) ?? visible.find((e) => e.document === document);
		try {
			await insertText(text, {
				selection: selections[0],
				selections,
				edit: (callback) => editor ? editor.edit(callback) : this.host.editInBackground(document, callback),
			}, undefined, false);
		} catch (err: unknown) {
			console.warn('[Verba] Inserting at the start position failed:', err);
			return { status: 'unreachable', reason: 'the file could not be edited' };
		}
		return { status: 'inserted', target: 'editor', document, replaced };
	}

	/** In document order; cursors that an edit moved to the same place count once. */
	private distinctSpans(): Span[] {
		return [...this.spans]
			.sort((a, b) => compare(a.start, b.start) || compare(a.end, b.end))
			.filter((s, i, all) => i === 0 || compare(s.start, all[i - 1].start) !== 0 || compare(s.end, all[i - 1].end) !== 0);
	}
}

/** Keeps the texts of one dictation or session that could not be inserted. They are in the history already. */
export class UndeliveredText {
	private readonly texts: string[] = [];
	private told = false;

	constructor(private readonly ports: { copy(text: string): Thenable<void>; warn(message: string): void }) {}

	/** Puts all of them on the clipboard and says so once. Never rejects. */
	async keep(text: string, reason: string): Promise<void> {
		this.texts.push(text);
		try {
			await this.ports.copy(this.texts.join('\n'));
		} catch (err: unknown) {
			console.warn('[Verba] Copying the undelivered text failed:', err);
			this.ports.warn(`Verba: Not inserted, ${reason}. Copying it failed too; the text is in the dictation history.`);
			return;
		}
		if (!this.told) {
			this.told = true;
			this.ports.warn(`Verba: Not inserted, ${reason}. The text is on the clipboard.`);
		}
	}
}

function compare(a: Pos, b: Pos): number {
	return a.line - b.line || a.character - b.character;
}

function moveSpan(span: Span, change: TextChange): Span {
	const { start, end } = change.range;
	const isCursor = compare(span.start, span.end) === 0;
	// A cursor goes behind text typed at it, like the real one. The same for a
	// selection that was replaced or deleted as a whole.
	if (isCursor || (compare(start, span.start) <= 0 && compare(end, span.end) >= 0)) {
		const at = movePos(span.end, change, true);
		return { start: at, end: at };
	}
	// Text added right before or after a selection does not become part of it.
	return { start: movePos(span.start, change, true), end: movePos(span.end, change, false) };
}

/** `p` after `change`; `behind`: whether text inserted exactly at `p` goes before it. */
function movePos(p: Pos, change: TextChange, behind: boolean): Pos {
	const { start, end } = change.range;
	const fromStart = compare(start, p);
	if (fromStart > 0 || (fromStart === 0 && (compare(end, p) > 0 || !behind))) { return p; }
	const lines = change.text.split(/\r\n|\r|\n/);
	const last = lines[lines.length - 1].length;
	const newEnd: Pos = {
		line: start.line + lines.length - 1,
		character: lines.length === 1 ? start.character + last : last,
	};
	if (compare(end, p) >= 0) { return newEnd; }
	return {
		line: p.line + newEnd.line - end.line,
		character: p.line === end.line ? newEnd.character + p.character - end.character : p.character,
	};
}
