/** Connects {@link DictationTarget} to VS Code (VERBA-97). */
import * as vscode from 'vscode';
import { DictationTarget, UndeliveredText, type TargetEditBuilder } from './dictationTarget';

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
function captureDictationTarget(preferTerminal: boolean): VerbaTarget {
	const target = DictationTarget.capture<vscode.TextDocument, vscode.Terminal>({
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
	// The next file opened with a single click would replace a preview tab, and
	// with it the target. Editing the file keeps its tab anyway.
	if (target.languageId !== undefined && vscode.window.tabGroups.activeTabGroup.activeTab?.isPreview) {
		void vscode.commands.executeCommand('workbench.action.keepEditor');
	}
	return target;
}

/** The targets still waiting for text: edits meanwhile must move their positions. */
export class WaitingTargets implements vscode.Disposable {
	private readonly targets = new Set<VerbaTarget>();
	private readonly listener = vscode.workspace.onDidChangeTextDocument((event) => {
		this.targets.forEach((target) => target.documentChanged(event.document, event.contentChanges));
	});

	/** Fixes a target now; {@link release} it once nothing more goes there. */
	capture(preferTerminal: boolean): VerbaTarget {
		const target = captureDictationTarget(preferTerminal);
		this.targets.add(target);
		return target;
	}

	release(target: VerbaTarget | undefined): void {
		if (target) { this.targets.delete(target); }
	}

	dispose(): void {
		this.listener.dispose();
	}
}

export function undeliveredText(): UndeliveredText {
	return new UndeliveredText({
		copy: (text) => vscode.env.clipboard.writeText(text),
		warn: (message) => { void vscode.window.showWarningMessage(message); },
	});
}
