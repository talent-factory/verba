import * as assert from 'assert';
import * as sinon from 'sinon';
import { CleanupConnectionError, CleanupService, type SecretStore } from '@verba/core';

import { createAnthropicTauriFetch, type FetchStreamEvent, type StreamChannelFactory } from '../../adapters/anthropicTauriFetch';
import type { InvokeFn } from '../../controller';

/**
 * VERBA-66 end to end on the frontend side: core's real `CleanupService`
 * with the real Anthropic SDK, fed by `createAnthropicTauriFetch` whose native
 * `anthropic_fetch_stream` is played by the test. Proves the SDK reads the
 * SSE body as it arrives (progress before the end), and that usage, API
 * errors and connection errors keep working through the streaming path.
 */
suite('streamed Claude cleanup through the native transport (VERBA-66)', () => {
	const secrets: SecretStore = {
		get: async () => 'sk-ant-test',
		store: async () => {},
		delete: async () => {},
	};

	/** Native side of the fake: each request's channel handler and settle functions. */
	function fakeNative() {
		const calls: { emit: (e: FetchStreamEvent) => void; resolve: () => void; reject: (e: unknown) => void }[] = [];
		let pendingHandler: ((e: FetchStreamEvent) => void) | undefined;
		const open: StreamChannelFactory = (onMessage) => { pendingHandler = onMessage; return {}; };
		const invoke = sinon.stub();
		invoke.withArgs('cancel_request').resolves(undefined);
		invoke.withArgs('anthropic_fetch_stream').callsFake(() => new Promise<void>((resolve, reject) => {
			calls.push({ emit: pendingHandler!, resolve, reject });
		}));
		const service = new CleanupService(secrets, undefined, {
			dangerouslyAllowBrowser: true,
			maxRetries: 0,
			fetch: createAnthropicTauriFetch(invoke as unknown as InvokeFn, open),
		});
		return { calls, invoke, service };
	}

	const sse = (type: string, data: object): FetchStreamEvent =>
		({ event: 'chunk', data: { text: `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n` } });

	async function until(cond: () => boolean): Promise<void> {
		for (let i = 0; i < 200 && !cond(); i++) { await new Promise((r) => setImmediate(r)); }
		assert.ok(cond(), 'condition not reached');
	}

	test('progress arrives before the stream ends; text and usage come through', async () => {
		const { calls, service } = fakeNative();
		const onChunk = sinon.stub();

		const result = service.processStreaming('hallo äh', undefined, onChunk);
		await until(() => calls.length === 1);
		const native = calls[0];
		native.emit({ event: 'head', data: { status: 200, headers: { 'content-type': 'text/event-stream' } } });
		native.emit(sse('message_start', {
			message: {
				id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-haiku-4-5-20251001',
				content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1 },
			},
		}));
		native.emit(sse('content_block_start', { index: 0, content_block: { type: 'text', text: '' } }));
		native.emit(sse('content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'Hallo' } }));

		await until(() => onChunk.called);
		assert.deepStrictEqual(onChunk.firstCall.args, [5], 'counted while the stream is still open');

		native.emit(sse('content_block_stop', { index: 0 }));
		native.emit(sse('message_delta', { delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 7 } }));
		native.emit(sse('message_stop', {}));
		native.emit({ event: 'end' });
		native.resolve();

		assert.strictEqual(await result, 'Hallo');
		assert.deepStrictEqual(service.lastUsage, { inputTokens: 10, outputTokens: 7 });
	});

	test('a failure before the head becomes CleanupConnectionError (offline fallback stays possible)', async () => {
		const { calls, service } = fakeNative();

		const result = service.processStreaming('hallo', undefined, sinon.stub());
		await until(() => calls.length === 1);
		calls[0].reject('Anthropic request failed: dns error');

		await assert.rejects(result, CleanupConnectionError);
	});

	test('a 401 after the head still reaches the API error handling', async () => {
		const { calls, service } = fakeNative();

		const result = service.processStreaming('hallo', undefined, sinon.stub());
		await until(() => calls.length === 1);
		calls[0].emit({ event: 'head', data: { status: 401, headers: { 'content-type': 'application/json' } } });
		calls[0].emit({ event: 'chunk', data: { text: '{"type":"error","error":{"type":"authentication_error","message":"invalid x-api-key"}}' } });
		calls[0].emit({ event: 'end' });
		calls[0].resolve();

		await assert.rejects(result, /Invalid Anthropic API key/);
	});
});
