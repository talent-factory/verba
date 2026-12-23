import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { WaitingTargets, type VerbaTarget } from '../../dictationTargetHost';

/** The start target against the real editor API (VERBA-97). */
suite('Dictation target', () => {
	let target: VerbaTarget;
	let targets: WaitingTargets;

	setup(() => {
		targets = new WaitingTargets();
	});

	teardown(async () => {
		targets.dispose();
		await vscode.commands.executeCommand('workbench.action.revertAndCloseActiveEditor');
		await vscode.commands.executeCommand('workbench.action.closeAllEditors');
	});

	const open = async (content: string): Promise<vscode.TextEditor> =>
		vscode.window.showTextDocument(await vscode.workspace.openTextDocument({ content }), { preview: false });

	test('inserts into the start file behind another tab, at every cursor', async () => {
		const editor = await open('one\ntwo');
		editor.selections = [new vscode.Selection(0, 3, 0, 3), new vscode.Selection(1, 0, 1, 3)];
		target = targets.capture(false);
		const other = await open('other');
		other.selection = new vscode.Selection(0, 1, 0, 3);

		const result = await target.insert('X', false);

		assert.strictEqual(result.status, 'inserted');
		assert.strictEqual(editor.document.getText(), 'oneX\nX');
		assert.strictEqual(other.document.getText(), 'other');
		assert.strictEqual(vscode.window.activeTextEditor?.document, other.document, 'no switch');
		assert.ok(other.selection.isEqual(new vscode.Selection(0, 1, 0, 3)), 'selection untouched');
	});

	test('follows edits above the cursor and puts the next text behind the last', async () => {
		const editor = await open('end');
		editor.selection = new vscode.Selection(0, 0, 0, 0);
		target = targets.capture(false);
		const edit = new vscode.WorkspaceEdit();
		edit.insert(editor.document.uri, new vscode.Position(0, 0), 'top\n');
		await vscode.workspace.applyEdit(edit);

		await target.insert('A', false);
		await open('other');
		await target.insert('B', false);

		assert.strictEqual(editor.document.getText(), 'top\nABend');
	});

	test('keeps the start file when it was only previewed and another one is opened', async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'verba-target-'));
		try {
			const preview = async (name: string): Promise<vscode.TextEditor> => {
				fs.writeFileSync(path.join(dir, name), name);
				const document = await vscode.workspace.openTextDocument(path.join(dir, name));
				return vscode.window.showTextDocument(document, { preview: true });
			};
			const editor = await preview('a.txt');
			assert.strictEqual(vscode.window.tabGroups.activeTabGroup.activeTab?.isPreview, true);
			target = targets.capture(false);
			await preview('b.txt');

			assert.strictEqual((await target.insert('X', false)).status, 'inserted');
			assert.strictEqual(editor.document.getText(), 'Xa.txt');
			await editor.document.save();
		} finally {
			await vscode.commands.executeCommand('workbench.action.closeAllEditors');
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	test('reports a closed file instead of inserting elsewhere', async () => {
		await open('');
		target = targets.capture(false);
		await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
		const other = await open('other');

		assert.strictEqual((await target.insert('X', false)).status, 'unreachable');
		assert.strictEqual(other.document.getText(), 'other');
	});
});
