import * as assert from 'assert';
import * as vscode from 'vscode';

suite('Extension', () => {
	suiteSetup(async () => {
		const ext = vscode.extensions.getExtension('talent-factory.verba');
		if (ext && !ext.isActive) {
			await ext.activate();
		}
	});

	test('extension activates successfully', () => {
		const ext = vscode.extensions.getExtension('talent-factory.verba');
		assert.ok(ext, 'Extension talent-factory.verba not found');
		assert.strictEqual(ext.isActive, true);
	});

	test('dictation.start command is registered', async () => {
		const commands = await vscode.commands.getCommands(true);
		assert.ok(
			commands.includes('dictation.start'),
			'dictation.start command not found in registered commands'
		);
	});

	test('dictation.generateGlossary command is registered', async () => {
		const commands = await vscode.commands.getCommands(true);
		assert.ok(
			commands.includes('dictation.generateGlossary'),
			'dictation.generateGlossary command not found in registered commands'
		);
	});

	test('dictation.start returns when the template picker is dismissed', async () => {
		// With no active editor (no file-type template) and no remembered
		// template (fresh profile per run, see runIntegrationTests.ts),
		// dictation.start opens the template QuickPick. Dismissing it ends the
		// command before the recorder starts (extension.ts: no template → return).
		// The command is not awaited directly: the picker would wait forever.
		await vscode.commands.executeCommand('workbench.action.closeAllEditors');
		assert.strictEqual(vscode.window.activeTextEditor, undefined, 'an editor is still active');

		let settled = false;
		const run = Promise.resolve(vscode.commands.executeCommand('dictation.start'))
			.finally(() => { settled = true; });

		const deadline = Date.now() + 5000;
		while (!settled && Date.now() < deadline) {
			await vscode.commands.executeCommand('workbench.action.closeQuickOpen');
			await new Promise((resolve) => setTimeout(resolve, 100));
		}

		assert.ok(settled, 'dictation.start did not return after the template picker was dismissed');
		// Rejects (and fails the test) if the command threw.
		await run;
	});
});
