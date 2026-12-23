import * as assert from 'assert';
import * as vscode from 'vscode';
import * as sinon from 'sinon';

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

	suite('invalid transcription settings (VERBA-93)', () => {
		const config = () => vscode.workspace.getConfiguration('verba.transcription');
		const set = (key: string, value: string | undefined) =>
			config().update(key, value, vscode.ConfigurationTarget.Global);

		teardown(async () => {
			sinon.restore();
			await set('provider', undefined);
			await set('localModel', undefined);
			await vscode.commands.executeCommand('workbench.action.closeAllEditors');
		});

		for (const [name, provider, localModel, expected] of [
			['unknown localModel', 'local', 'bsae', /"bsae".*Valid models: tiny, base/],
			['unknown provider', 'lokal', undefined, /"lokal".*Valid values: deepgram, local/],
		] as const) {
			test(`${name}: single and continuous dictation stop with the message`, async () => {
				const showError = sinon.stub(vscode.window, 'showErrorMessage').resolves(undefined);
				const quickPick = sinon.stub(vscode.window, 'showQuickPick').resolves(undefined);
				const inputBox = sinon.stub(vscode.window, 'showInputBox').resolves(undefined);
				// An active editor, so continuous dictation does not hand over to dictation.start.
				await vscode.window.showTextDocument(await vscode.workspace.openTextDocument({ content: '' }));
				await set('localModel', localModel);
				await set('provider', provider);
				assert.strictEqual(showError.callCount, 1, 'no message when the setting changed');
				assert.match(String(showError.firstCall.args[0]), expected);

				for (const command of ['dictation.start', 'dictation.startContinuous']) {
					showError.resetHistory();
					assert.ok(vscode.window.activeTextEditor, 'no active editor: continuous would hand over to dictation.start');
					await vscode.commands.executeCommand(command);
					assert.strictEqual(showError.callCount, 1, command);
					assert.match(String(showError.firstCall.args[0]), expected);
				}
				assert.ok(quickPick.notCalled, 'got as far as the template picker');
				assert.ok(inputBox.notCalled, 'asked for a Deepgram key');

				// Corrected without a restart: dictation gets past the check to the template picker.
				await set('localModel', undefined);
				await set('provider', 'local');
				showError.resetHistory();
				await vscode.commands.executeCommand('dictation.start');
				assert.ok(showError.notCalled);
				assert.ok(quickPick.calledOnce);
			});
		}

		test('valid local provider: continuous dictation refuses before the picker and the key prompt (VERBA-95)', async () => {
			const showError = sinon.stub(vscode.window, 'showErrorMessage').resolves(undefined);
			const quickPick = sinon.stub(vscode.window, 'showQuickPick').resolves(undefined);
			const inputBox = sinon.stub(vscode.window, 'showInputBox').resolves(undefined);
			await vscode.window.showTextDocument(await vscode.workspace.openTextDocument({ content: '' }));
			await set('provider', 'local');
			assert.ok(showError.notCalled, 'the setting itself is valid');

			await vscode.commands.executeCommand('dictation.startContinuous');

			assert.strictEqual(showError.callCount, 1);
			assert.match(String(showError.firstCall.args[0]), /streams audio to Deepgram.*single dictation.*"deepgram"/);
			assert.ok(quickPick.notCalled, 'got as far as the template picker');
			assert.ok(inputBox.notCalled, 'asked for a Deepgram key');
		});

		// Last: choosing a template here makes later runs skip the picker.
		for (const [name, provider, expected] of [
			['becomes invalid', 'lokal', /Unknown transcription provider "lokal"/],
			['changes to local (VERBA-95)', 'local', /streams audio to Deepgram/],
		] as const) {
			test(`continuous dictation stops if the setting ${name} while the key prompt is open`, async () => {
				const showError = sinon.stub(vscode.window, 'showErrorMessage').resolves(undefined);
				sinon.stub(vscode.window, 'showQuickPick').callsFake((async (items: any) => (await items)[0]) as any);
				const inputBox = sinon.stub(vscode.window, 'showInputBox').callsFake(async () => {
					await set('provider', provider);
					showError.resetHistory();
					return 'dg-not-a-real-key';
				});
				await vscode.window.showTextDocument(await vscode.workspace.openTextDocument({ content: '' }));

				await vscode.commands.executeCommand('dictation.startContinuous');
				await deleteDeepgramKey();

				assert.ok(inputBox.calledOnce, 'the key prompt did not open');
				assert.strictEqual(showError.callCount, 1);
				assert.match(String(showError.firstCall.args[0]), expected);
			});
		}

		/** The prompt stores the key it got; without it, the next run asks again. */
		async function deleteDeepgramKey(): Promise<void> {
			(vscode.window.showQuickPick as unknown as sinon.SinonStub).callsFake(async (items: any) => {
				const list = await items;
				return list.find((i: any) => i.action === 'delete' || i.keyLabel === 'Deepgram');
			});
			await vscode.commands.executeCommand('dictation.manageApiKeys');
		}
	});
});
