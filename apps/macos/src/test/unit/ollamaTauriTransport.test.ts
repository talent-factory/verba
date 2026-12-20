import * as assert from 'assert';
import * as sinon from 'sinon';
import { LocalCleanupUnavailableError } from '@verba/core';
import { createOllamaTauriTransport, OLLAMA_UNREACHABLE } from '../../ollamaTauriTransport';

suite('createOllamaTauriTransport (VERBA-15)', () => {
	test('sends path, JSON body and a request id to ollama_request', async () => {
		const invoke = sinon.stub().resolves({ status: 200, body: '{}' });
		const transport = createOllamaTauriTransport(invoke);
		const res = await transport.post('/api/chat', { model: 'm', stream: false, think: false, keep_alive: '1m', options: { temperature: 0, num_ctx: 1 }, messages: [] });
		assert.deepStrictEqual(res, { status: 200, body: '{}' });
		const [cmd, args] = invoke.firstCall.args;
		assert.strictEqual(cmd, 'ollama_request');
		assert.strictEqual(args.request.path, '/api/chat');
		assert.strictEqual(JSON.parse(args.request.body).model, 'm');
		assert.ok(typeof args.request.requestId === 'string' && args.request.requestId.length > 0);
	});

	test('a GET has no body', async () => {
		const invoke = sinon.stub().resolves({ status: 200, body: '{"models":[]}' });
		await createOllamaTauriTransport(invoke).get('/api/tags');
		assert.strictEqual(invoke.firstCall.args[1].request.body, undefined);
	});

	test('the unreachable sentinel becomes LocalCleanupUnavailableError', async () => {
		// Tauri rejects a failed command with the plain error string.
		const invoke = sinon.stub().callsFake(() => Promise.reject(`${OLLAMA_UNREACHABLE}: connection refused`));
		await assert.rejects(() => createOllamaTauriTransport(invoke).get('/api/tags'), LocalCleanupUnavailableError);
	});

	test('an abort cancels the native request and rejects as AbortError', async () => {
		let reject!: (e: unknown) => void;
		const invoke = sinon.stub().callsFake((cmd: string) => cmd === 'cancel_request'
			? Promise.resolve()
			: new Promise((_, r) => { reject = r; }));
		const ac = new AbortController();
		const pending = createOllamaTauriTransport(invoke).get('/api/tags', ac.signal);
		ac.abort();
		reject('ollama_request cancelled');
		await assert.rejects(() => pending, (e: unknown) => (e as Error).name === 'AbortError');
		assert.ok(invoke.calledWith('cancel_request', sinon.match.object));
	});

	test('an already aborted signal sends nothing', async () => {
		const invoke = sinon.stub();
		const ac = new AbortController();
		ac.abort();
		await assert.rejects(() => createOllamaTauriTransport(invoke).get('/api/tags', ac.signal), (e: unknown) => (e as Error).name === 'AbortError');
		assert.ok(invoke.notCalled);
	});
});
