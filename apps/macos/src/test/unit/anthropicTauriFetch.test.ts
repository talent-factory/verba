import * as assert from 'assert';
import * as sinon from 'sinon';
import { CleanupConnectionError } from '@verba/core';

import { createAnthropicTauriFetch, type FetchStreamEvent, type StreamChannelFactory } from '../../adapters/anthropicTauriFetch';
import type { InvokeFn } from '../../controller';

suite('anthropicTauriFetch', () => {
	test('routes a POST through the Rust anthropic_fetch command and reconstructs the Response', async () => {
		const invoke = sinon.stub().resolves({
			status: 200,
			headers: { 'content-type': 'application/json', 'request-id': 'req_123' },
			body: '{"id":"msg_1"}',
		});
		const fetchFn = createAnthropicTauriFetch(invoke as unknown as InvokeFn);

		const res = await fetchFn('https://api.anthropic.com/v1/messages', {
			method: 'POST',
			headers: new Headers({ 'x-api-key': 'sk-ant-xxx', 'content-type': 'application/json' }),
			body: '{"model":"claude"}',
		});

		// Called the Rust command with the flattened request the command expects.
		assert.strictEqual(invoke.calledOnce, true);
		assert.strictEqual(invoke.firstCall.args[0], 'anthropic_fetch');
		const payload = (invoke.firstCall.args[1] as { request: { url: string; method: string; headers: Record<string, string>; body: string | null } }).request;
		assert.strictEqual(payload.url, 'https://api.anthropic.com/v1/messages');
		assert.strictEqual(payload.method, 'POST');
		assert.strictEqual(payload.headers['x-api-key'], 'sk-ant-xxx');
		assert.strictEqual(payload.headers['content-type'], 'application/json');
		assert.strictEqual(payload.body, '{"model":"claude"}');

		// Reconstructed a faithful WHATWG Response the SDK can consume.
		assert.strictEqual(res.status, 200);
		assert.strictEqual(res.headers.get('request-id'), 'req_123');
		assert.strictEqual(await res.text(), '{"id":"msg_1"}');
	});

	test('a pre-aborted signal rejects with AbortError and never calls the Rust command', async () => {
		const invoke = sinon.stub().resolves({ status: 200, headers: {}, body: '' });
		const fetchFn = createAnthropicTauriFetch(invoke as unknown as InvokeFn);
		const ac = new AbortController();
		ac.abort();

		await assert.rejects(
			fetchFn('https://api.anthropic.com/v1/messages', { method: 'POST', signal: ac.signal }),
			(err: Error) => err.name === 'AbortError',
		);
		assert.strictEqual(invoke.called, false);
	});

	test('passes a non-2xx status and error body through unchanged so the SDK handles it', async () => {
		// The Rust command returns error statuses as Ok(HttpResponse), not Err, so
		// the SDK sees the real 401/429/529 and core's handleApiError fires. If the
		// adapter dropped the status this would silently degrade to an opaque error.
		const invoke = sinon.stub().resolves({
			status: 401,
			headers: { 'content-type': 'application/json' },
			body: '{"type":"error","error":{"type":"authentication_error"}}',
		});
		const fetchFn = createAnthropicTauriFetch(invoke as unknown as InvokeFn);

		const res = await fetchFn('https://api.anthropic.com/v1/messages', { method: 'POST', body: '{}' });

		assert.strictEqual(res.status, 401);
		assert.strictEqual(res.ok, false);
		assert.strictEqual(await res.text(), '{"type":"error","error":{"type":"authentication_error"}}');
	});

	test('converts plain-object headers (not just a Headers instance)', async () => {
		const invoke = sinon.stub().resolves({ status: 200, headers: {}, body: '{}' });
		const fetchFn = createAnthropicTauriFetch(invoke as unknown as InvokeFn);

		await fetchFn('https://api.anthropic.com/v1/messages', {
			method: 'POST',
			headers: { 'x-api-key': 'sk-ant-xxx', 'anthropic-version': '2023-06-01' },
			body: '{}',
		});

		const payload = (invoke.firstCall.args[1] as { request: { headers: Record<string, string> } }).request;
		assert.strictEqual(payload.headers['x-api-key'], 'sk-ant-xxx');
		assert.strictEqual(payload.headers['anthropic-version'], '2023-06-01');
	});

	test('bridges a mid-flight abort to cancel_request with the same requestId', async () => {
		// The core cost-leak fix (TF-521): once `anthropic_fetch` is dispatched a
		// Tauri `invoke` can't be cancelled, so on abort the adapter must instead
		// fire `cancel_request` with the id it minted, which cancels the token the
		// Rust command is `select!`ing on and stops the in-flight reqwest.
		const ac = new AbortController();
		let capturedRequestId: string | undefined;
		let resolveFetch: (v: { status: number; headers: Record<string, string>; body: string }) => void = () => {};
		const invoke = sinon.stub();
		invoke.withArgs('anthropic_fetch').callsFake((_cmd: string, args: { request: { requestId?: string } }) => {
			capturedRequestId = args.request.requestId;
			return new Promise((resolve) => { resolveFetch = resolve as typeof resolveFetch; });
		});
		invoke.withArgs('cancel_request').resolves(undefined);
		const fetchFn = createAnthropicTauriFetch(invoke as unknown as InvokeFn);

		const p = fetchFn('https://api.anthropic.com/v1/messages', { method: 'POST', body: '{}', signal: ac.signal });
		await Promise.resolve(); // let the invoke('anthropic_fetch') call happen
		assert.ok(capturedRequestId, 'a requestId was minted and sent to anthropic_fetch');

		ac.abort();
		await Promise.resolve(); // let the abort listener run

		const cancelCall = invoke.getCalls().find((c) => c.args[0] === 'cancel_request');
		assert.ok(cancelCall, 'cancel_request was invoked on abort');
		assert.strictEqual((cancelCall!.args[1] as { requestId: string }).requestId, capturedRequestId);

		// Settle the native call so the returned promise resolves cleanly.
		resolveFetch({ status: 200, headers: {}, body: '{}' });
		await p;
	});

	test('removes the abort listener once the request settles (no late cancel_request)', async () => {
		const ac = new AbortController();
		const invoke = sinon.stub();
		invoke.withArgs('anthropic_fetch').resolves({ status: 200, headers: {}, body: '{}' });
		invoke.withArgs('cancel_request').resolves(undefined);
		const fetchFn = createAnthropicTauriFetch(invoke as unknown as InvokeFn);

		await fetchFn('https://api.anthropic.com/v1/messages', { method: 'POST', body: '{}', signal: ac.signal });
		ac.abort(); // fires only *after* the request already completed

		assert.strictEqual(invoke.getCalls().some((c) => c.args[0] === 'cancel_request'), false, 'a settled request must not leave a listener that cancels a reused signal');
	});

	test('a null-body status (204) rebuilds a Response without throwing', async () => {
		// `new Response(body, { status: 204 })` throws if body is non-null; the
		// adapter must pass null for such statuses.
		const invoke = sinon.stub().resolves({ status: 204, headers: {}, body: '' });
		const fetchFn = createAnthropicTauriFetch(invoke as unknown as InvokeFn);

		const res = await fetchFn('https://api.anthropic.com/v1/messages', { method: 'POST', body: '{}' });

		assert.strictEqual(res.status, 204);
		assert.strictEqual(await res.text(), '');
	});

	suite('streaming (anthropic_fetch_stream, VERBA-66)', () => {
		const URL_ = 'https://api.anthropic.com/v1/messages';
		const STREAM_BODY = '{"model":"claude","stream":true}';

		/** A fake channel factory; `emit` plays the Rust side's messages. */
		function fakeChannel(): { open: StreamChannelFactory; emit: (e: FetchStreamEvent) => void } {
			let handler: ((e: FetchStreamEvent) => void) | undefined;
			return {
				open: (onMessage) => { handler = onMessage; return { fake: 'channel' }; },
				emit: (e) => handler?.(e),
			};
		}

		/** An `anthropic_fetch_stream` call that stays open until settled by the test. */
		function pendingInvoke() {
			let settle: { resolve: () => void; reject: (e: unknown) => void } | undefined;
			const invoke = sinon.stub();
			invoke.withArgs('anthropic_fetch_stream').callsFake(() => new Promise<void>((resolve, reject) => { settle = { resolve, reject }; }));
			invoke.withArgs('cancel_request').resolves(undefined);
			return { invoke, settle: () => settle! };
		}

		test('a streamed request resolves at the head and delivers the body chunk by chunk', async () => {
			const ch = fakeChannel();
			const { invoke, settle } = pendingInvoke();
			const fetchFn = createAnthropicTauriFetch(invoke as unknown as InvokeFn, ch.open);

			const p = fetchFn(URL_, { method: 'POST', body: STREAM_BODY });
			await Promise.resolve();
			assert.strictEqual(invoke.firstCall.args[0], 'anthropic_fetch_stream');
			const args = invoke.firstCall.args[1] as { request: { body: string; requestId: string }; onEvent: unknown };
			assert.strictEqual(args.request.body, STREAM_BODY);
			assert.deepStrictEqual(args.onEvent, { fake: 'channel' });

			ch.emit({ event: 'head', data: { status: 200, headers: { 'content-type': 'text/event-stream' } } });
			const res = await p;
			assert.strictEqual(res.status, 200);
			assert.strictEqual(res.headers.get('content-type'), 'text/event-stream');

			const reader = res.body!.getReader();
			const decoder = new TextDecoder();
			ch.emit({ event: 'chunk', data: { text: 'data: a\n' } });
			assert.strictEqual(decoder.decode((await reader.read()).value), 'data: a\n', 'first chunk readable before the end');
			ch.emit({ event: 'chunk', data: { text: 'data: ü\n' } });
			ch.emit({ event: 'end' });
			settle().resolve();
			assert.strictEqual(decoder.decode((await reader.read()).value), 'data: ü\n');
			assert.strictEqual((await reader.read()).done, true);
		});

		test('a non-streamed request keeps the buffered anthropic_fetch path', async () => {
			const ch = fakeChannel();
			const invoke = sinon.stub().resolves({ status: 200, headers: {}, body: '{"id":"msg_1"}' });
			const fetchFn = createAnthropicTauriFetch(invoke as unknown as InvokeFn, ch.open);

			const res = await fetchFn(URL_, { method: 'POST', body: '{"model":"claude"}' });

			assert.strictEqual(invoke.firstCall.args[0], 'anthropic_fetch');
			assert.strictEqual(await res.text(), '{"id":"msg_1"}');
		});

		test('a failure before the head rejects the fetch (the SDK maps it to a connection error)', async () => {
			const ch = fakeChannel();
			const { invoke, settle } = pendingInvoke();
			const fetchFn = createAnthropicTauriFetch(invoke as unknown as InvokeFn, ch.open);

			const p = fetchFn(URL_, { method: 'POST', body: STREAM_BODY });
			await Promise.resolve();
			settle().reject('Anthropic request failed: dns error');

			await assert.rejects(p, /dns error/);
		});

		test('a failure after the head errors the body stream as a lost connection', async () => {
			const ch = fakeChannel();
			const { invoke, settle } = pendingInvoke();
			const fetchFn = createAnthropicTauriFetch(invoke as unknown as InvokeFn, ch.open);

			const p = fetchFn(URL_, { method: 'POST', body: STREAM_BODY });
			await Promise.resolve();
			ch.emit({ event: 'head', data: { status: 200, headers: {} } });
			const res = await p;
			settle().reject('failed to read the Anthropic response body: reset');

			await assert.rejects(res.text(), (err: Error) => err instanceof CleanupConnectionError && /reset/.test(err.message));
		});

		test('an error status passes its body through, so core still sees 401/429', async () => {
			const ch = fakeChannel();
			const { invoke, settle } = pendingInvoke();
			const fetchFn = createAnthropicTauriFetch(invoke as unknown as InvokeFn, ch.open);

			const p = fetchFn(URL_, { method: 'POST', body: STREAM_BODY });
			await Promise.resolve();
			ch.emit({ event: 'head', data: { status: 401, headers: { 'content-type': 'application/json' } } });
			ch.emit({ event: 'chunk', data: { text: '{"type":"error"}' } });
			ch.emit({ event: 'end' });
			settle().resolve();
			const res = await p;

			assert.strictEqual(res.status, 401);
			assert.strictEqual(await res.text(), '{"type":"error"}');
		});

		test('an abort mid-stream cancels the native request and errors the body', async () => {
			const ch = fakeChannel();
			const { invoke } = pendingInvoke();
			const fetchFn = createAnthropicTauriFetch(invoke as unknown as InvokeFn, ch.open);
			const ac = new AbortController();

			const p = fetchFn(URL_, { method: 'POST', body: STREAM_BODY, signal: ac.signal });
			await Promise.resolve();
			const requestId = (invoke.firstCall.args[1] as { request: { requestId: string } }).request.requestId;
			ch.emit({ event: 'head', data: { status: 200, headers: {} } });
			const res = await p;
			ac.abort();

			const cancel = invoke.getCalls().find((c) => c.args[0] === 'cancel_request');
			assert.strictEqual((cancel?.args[1] as { requestId: string }).requestId, requestId);
			await assert.rejects(res.text(), (err: Error) => err.name === 'AbortError');
		});

		test('a head the Response cannot take (bad status) rejects instead of hanging', async () => {
			const ch = fakeChannel();
			const { invoke } = pendingInvoke();
			const fetchFn = createAnthropicTauriFetch(invoke as unknown as InvokeFn, ch.open);
			const warn = sinon.stub(console, 'warn');
			try {
				const p = fetchFn(URL_, { method: 'POST', body: STREAM_BODY });
				await Promise.resolve();
				assert.doesNotThrow(() => ch.emit({ event: 'head', data: { status: 999, headers: {} } }), 'nothing escapes into the channel');

				await assert.rejects(p, RangeError);
				assert.ok(invoke.getCalls().some((c) => c.args[0] === 'cancel_request'), 'native request stopped');
			} finally {
				warn.restore();
			}
		});

		test('a reader that cancels the body stops the native request; later messages are ignored', async () => {
			const ch = fakeChannel();
			const { invoke } = pendingInvoke();
			const fetchFn = createAnthropicTauriFetch(invoke as unknown as InvokeFn, ch.open);

			const p = fetchFn(URL_, { method: 'POST', body: STREAM_BODY });
			await Promise.resolve();
			ch.emit({ event: 'head', data: { status: 200, headers: {} } });
			const res = await p;
			await res.body!.cancel();

			assert.ok(invoke.getCalls().some((c) => c.args[0] === 'cancel_request'));
			assert.doesNotThrow(() => {
				ch.emit({ event: 'chunk', data: { text: 'late' } });
				ch.emit({ event: 'end' });
			});
		});

		test('an abort after the native call already settled still ends a body whose end never came', async () => {
			// Channel messages travel apart from the invoke response: the listener
			// must stay until the stream is done, not until the invoke settles.
			const ch = fakeChannel();
			const { invoke, settle } = pendingInvoke();
			const fetchFn = createAnthropicTauriFetch(invoke as unknown as InvokeFn, ch.open);
			const ac = new AbortController();

			const p = fetchFn(URL_, { method: 'POST', body: STREAM_BODY, signal: ac.signal });
			await Promise.resolve();
			ch.emit({ event: 'head', data: { status: 200, headers: {} } });
			const res = await p;
			settle().resolve();
			await Promise.resolve();
			ac.abort();

			await assert.rejects(res.text(), (err: Error) => err.name === 'AbortError');
		});

		test('an abort before the head rejects the fetch with AbortError', async () => {
			const ch = fakeChannel();
			const { invoke } = pendingInvoke();
			const fetchFn = createAnthropicTauriFetch(invoke as unknown as InvokeFn, ch.open);
			const ac = new AbortController();

			const p = fetchFn(URL_, { method: 'POST', body: STREAM_BODY, signal: ac.signal });
			await Promise.resolve();
			ac.abort();

			await assert.rejects(p, (err: Error) => err.name === 'AbortError');
		});
	});
});
