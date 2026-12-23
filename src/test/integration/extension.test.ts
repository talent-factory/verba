import * as assert from 'assert';
import * as vscode from 'vscode';
import * as sinon from 'sinon';
import * as fs from 'fs';
import * as child_process from 'child_process';
import { EventEmitter } from 'events';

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
				await deleteKey('Deepgram');

				assert.ok(inputBox.calledOnce, 'the key prompt did not open');
				assert.strictEqual(showError.callCount, 1);
				assert.match(String(showError.firstCall.args[0]), expected);
			});
		}

		suite('settings change ends a session (VERBA-95)', () => {
			/** Stands in for the global WebSocket the Deepgram SDK connects with. */
			class FakeSocket {
				static all: FakeSocket[] = [];
				readyState = 0;
				onopen?: (e: unknown) => void;
				onmessage?: (e: { data: string }) => void;
				send = sinon.stub();
				close = sinon.stub();
				constructor() { FakeSocket.all.push(this); }
				open(): void { this.readyState = 1; this.onopen?.({}); }
				receive(data: unknown): void { this.onmessage?.({ data: JSON.stringify(data) }); }
			}
			const realWebSocket = (globalThis as any).WebSocket;
			let clipboard: string;
			let showError: sinon.SinonStub;
			let showWarning: sinon.SinonStub;
			let write: sinon.SinonStub;
			let proc: any;

			const until = async (what: string, ready: () => boolean) => {
				const deadline = Date.now() + 5000;
				while (!ready()) {
					assert.ok(Date.now() < deadline, `timed out waiting for: ${what}`);
					await new Promise((resolve) => setTimeout(resolve, 20));
				}
			};

			setup(async () => {
				clipboard = await vscode.env.clipboard.readText();
				FakeSocket.all = [];
				(globalThis as any).WebSocket = FakeSocket;
				const existsSync = fs.existsSync;
				sinon.stub(fs, 'existsSync').callsFake((p) => /ffmpeg/.test(String(p)) || existsSync(p));
				proc = new EventEmitter();
				write = sinon.stub().callsFake(() => { setImmediate(() => proc.emit('close', 0)); return true; });
				Object.assign(proc, { stdout: new EventEmitter(), stderr: new EventEmitter(), stdin: { write }, kill: sinon.stub() });
				const spawn = child_process.spawn;
				sinon.stub(child_process, 'spawn').callsFake(((cmd: string, ...rest: any[]) =>
					/ffmpeg/.test(cmd) ? proc : (spawn as any)(cmd, ...rest)) as any);
				showError = sinon.stub(vscode.window, 'showErrorMessage').resolves(undefined);
				showWarning = sinon.stub(vscode.window, 'showWarningMessage').resolves(undefined);
				sinon.stub(vscode.window, 'showQuickPick').callsFake((async (items: any) => (await items)[0]) as any);
				// No Anthropic key: the cleanup fails without a request and the raw text is used.
				sinon.stub(vscode.window, 'showInputBox').callsFake(async (options) =>
					/Deepgram/.test(options?.prompt ?? '') ? 'dg-not-a-real-key' : undefined);
			});

			teardown(async () => {
				await deleteKey('Deepgram');
				(globalThis as any).WebSocket = realWebSocket;
				await vscode.env.clipboard.writeText(clipboard);
			});

			const start = () => Promise.resolve(vscode.commands.executeCommand('dictation.startContinuous'));

			test('a second press while starting opens no second session; local cancels the start at once', async () => {
				await vscode.window.showTextDocument(await vscode.workspace.openTextDocument({ content: '' }));
				const run = start();
				await until('socket', () => FakeSocket.all.length > 0);
				await start();
				assert.strictEqual(FakeSocket.all.length, 1);

				const changed = Date.now();
				await set('provider', 'local');
				await run;
				assert.ok(Date.now() - changed < 5000, 'waited for the connection timeout');
				assert.strictEqual(showError.callCount, 1);
				assert.match(String(showError.firstCall.args[0]), /was not started.*Deepgram/);
				assert.ok(!(child_process.spawn as sinon.SinonStub).getCalls().some(c => /ffmpeg/.test(c.args[0])));
			});

			test('local stops a running session; its last words go to the start file, not into the one in front', async () => {
				const dictated = await vscode.workspace.openTextDocument({ content: '' });
				await vscode.window.showTextDocument(dictated);
				const run = start();
				await until('socket', () => FakeSocket.all.length > 0);
				const socket = FakeSocket.all[0];
				socket.open();
				await run;
				assert.ok(showError.notCalled, String(showError.firstCall?.args[0]));
				socket.receive({ type: 'Results', is_final: true, channel: { alternatives: [{ transcript: 'last words' }] } });

				const other = await vscode.workspace.openTextDocument({ content: '{}' });
				await vscode.window.showTextDocument(other, { preview: false });
				await set('provider', 'local');
				assert.ok(showWarning.calledWithMatch(/Stopping continuous dictation/));
				socket.send.resetHistory();
				proc.stdout.emit('data', Buffer.from([1, 2]));

				await until('last words', () => dictated.getText() === 'last words');
				await new Promise((resolve) => setTimeout(resolve, 200));
				assert.ok(write.calledWith('q'), 'ffmpeg was not stopped');
				assert.ok(!socket.send.getCalls().some(c => typeof c.args[0] !== 'string'), 'audio sent after the change');
				assert.strictEqual(other.getText(), '{}');
			});

			const say = (socket: FakeSocket, transcript: string) =>
				socket.receive({ type: 'Results', is_final: true, channel: { alternatives: [{ transcript }] } });
			const startRunning = async (): Promise<FakeSocket> => {
				await vscode.window.showTextDocument(await vscode.workspace.openTextDocument({ content: '' }));
				const run = start();
				await until('socket', () => FakeSocket.all.length > 0);
				FakeSocket.all[0].open();
				await run;
				assert.ok(showError.notCalled, String(showError.firstCall?.args[0]));
				return FakeSocket.all[0];
			};
			/** `CloseStream` goes out twice: at the end of the audio and, after the drain, to close. */
			const ended = (socket: FakeSocket) => until('end of the session', () =>
				socket.send.getCalls().filter(c => /CloseStream/.test(String(c.args[0]))).length >= 2);

			test('the last words go to the clipboard if the start file was closed', async () => {
				const socket = await startRunning();
				await vscode.commands.executeCommand('workbench.action.revertAndCloseActiveEditor');
				const other = await vscode.workspace.openTextDocument({ content: 'other' });
				await vscode.window.showTextDocument(other, { preview: false });
				say(socket, 'last words');
				await set('provider', 'local');
				await until('held text', () => showWarning.calledWithMatch(sinon.match(/the file was closed. The text is on the clipboard/)));
				assert.strictEqual(await vscode.env.clipboard.readText(), 'last words');
				assert.strictEqual(other.getText(), 'other');
				await ended(socket);
			});

			test('local during the user\'s own stop: ffmpeg\'s remaining audio is not sent', async () => {
				const socket = await startRunning();
				write.callsFake(() => true); // ffmpeg does not react yet
				const stopped = start();
				await until('stop', () => write.calledWith('q'));
				await set('provider', 'local');
				socket.send.resetHistory();
				proc.stdout.emit('data', Buffer.from([1, 2]));
				assert.ok(!socket.send.getCalls().some(c => typeof c.args[0] !== 'string'), 'audio sent after the change');
				proc.emit('close', 0);
				await stopped;
			});

			test('the shortcut also ends a cleanup that waits for the Anthropic key', async () => {
				let answer: (key: undefined) => void = () => {};
				const inputBox = (vscode.window.showInputBox as unknown as sinon.SinonStub).callsFake((options) =>
					/Deepgram/.test(options?.prompt ?? '') ? Promise.resolve('dg-not-a-real-key') : new Promise((resolve) => { answer = resolve; }));
				try {
					const socket = await startRunning();
					say(socket, 'last words');
					await set('provider', 'local');
					await until('key prompt', () => inputBox.calledWithMatch({ prompt: sinon.match(/Anthropic/) }));

					await start();
					await until('message', () => showWarning.calledWithMatch(sinon.match(/post-processing was cancelled. The text is on the clipboard/)));
					assert.strictEqual(await vscode.env.clipboard.readText(), 'last words');
				} finally {
					answer(undefined);
				}
				await new Promise((resolve) => setTimeout(resolve, 100));
				assert.strictEqual(vscode.window.activeTextEditor?.document.getText(), '', 'inserted after the prompt closed');
			});

			test('the shortcut ends a stuck cleanup and holds all remaining words', async () => {
				(vscode.window.showInputBox as unknown as sinon.SinonStub).resolves('not-a-real-key');
				const realFetch = globalThis.fetch;
				const hanging = sinon.stub().callsFake((_url: unknown, init?: RequestInit) => new Promise((_resolve, reject) => {
					init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
				}));
				globalThis.fetch = hanging as any;
				try {
					const socket = await startRunning();
					say(socket, 'one');
					socket.receive({ type: 'UtteranceEnd' });
					await until('cleanup request', () => hanging.called);
					say(socket, 'two');
					await set('provider', 'local');
					await ended(socket);

					const recordings = () => (child_process.spawn as sinon.SinonStub).getCalls().filter(c => /ffmpeg/.test(c.args[0])).length;
					const before = recordings();
					await vscode.commands.executeCommand('dictation.start');
					assert.ok(showWarning.calledWithMatch(sinon.match(/still finishing/)), 'single dictation started during the stop');
					assert.strictEqual(recordings(), before);

					await start();
					await until('message', () => showWarning.calledWithMatch(sinon.match(/post-processing was cancelled. The text is on the clipboard/)));
					await new Promise((resolve) => setTimeout(resolve, 200));
					assert.strictEqual(await vscode.env.clipboard.readText(), 'one\ntwo');
					assert.strictEqual(vscode.window.activeTextEditor?.document.getText(), '');
					assert.strictEqual(hanging.callCount, 1, 'the second segment was sent to Claude');
					// The session is over: the shortcut is back to a normal start, which is refused.
					await start();
					assert.ok(showError.calledWithMatch(sinon.match(/streams audio to Deepgram/)));
				} finally {
					globalThis.fetch = realFetch;
					await deleteKey('Anthropic');
				}
			});
		});

		/** The prompt stores the key it got; without it, the next run asks again. */
		async function deleteKey(label: string): Promise<void> {
			(vscode.window.showQuickPick as unknown as sinon.SinonStub).callsFake(async (items: any) => {
				const list = await items;
				return list.find((i: any) => i.action === 'delete' || i.keyLabel === label);
			});
			await vscode.commands.executeCommand('dictation.manageApiKeys');
		}
	});
});
