/** Connects {@link DictationTarget} to VS Code (VERBA-97). */
import * as vscode from 'vscode';
import { DictationTarget, type TargetEditBuilder } from './dictationTarget';

export type VerbaTarget = DictationTarget<vscode.TextDocument, vscode.Terminal>;

/** Whether a tab or a visible editor shows the document. */
function isDocumentOpen(document: vscode.TextDocument): boolean {
	if (document.isClosed) { return false; }
	if (vscode.window.visibleTextEditors.some((e) => e.document === document)) { return true; }
	const uri = document.uri.toString();
	return vscode.window.tabGroups.all.some((group) => group.tabs.some(({ input }) => {
		if (input instanceof vscode.TabInputText || input instanceof vscode.TabInputCustom) { return input.uri.toString() === uri; }
		if (input instanceof vscode.TabInputTextDiff) { return [input.original, input.modified].some((u) => u.toString() === uri); }
		// A cell has its own URI, with the path of its notebook.
		if (input instanceof vscode.TabInputNotebook) { return document.uri.scheme === 'vscode-notebook-cell' && input.uri.path === document.uri.path; }
		return false;
	}));
}

/** Fixes where a dictation goes: what is active now (VERBA-97). */
export function captureDictationTarget(preferTerminal: boolean): VerbaTarget {
	return DictationTarget.capture<vscode.TextDocument, vscode.Terminal>({
		activeEditor: () => vscode.window.activeTextEditor,
		activeTerminal: () => vscode.window.activeTerminal,
		visibleEditors: () => vscode.window.visibleTextEditors,
		isOpen: isDocumentOpen,
		editInBackground: (document, callback) => {
			const edit = new vscode.WorkspaceEdit();
			const builder: TargetEditBuilder = {
				insert: (position, value) => edit.insert(document.uri, position as vscode.Position, value),
				replace: (location, value) => edit.replace(document.uri, location as vscode.Range, value),
			};
			callback(builder);
			return vscode.workspace.applyEdit(edit);
		},
		createSelection: (start, end) => new vscode.Selection(start.line, start.character, end.line, end.character),
	}, preferTerminal);
}
