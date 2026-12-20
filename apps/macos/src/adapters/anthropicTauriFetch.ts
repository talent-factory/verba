import { CleanupConnectionError } from '@verba/core';
import type { InvokeFn } from '../controller';

/** `fetch`-compatible signature (matches the Anthropic SDK's `Fetch` type). */
type FetchFn = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

/** Shape returned by the Rust `anthropic_fetch` command. */
interface RustHttpResponse {
	status: number;
	headers: Record<string, string>;
	body: string;
}

/** Flattens any `HeadersInit` (Headers, array, or record) to a plain record. */
function headersToRecord(headers: HeadersInit | undefined): Record<string, string> {
	const out: Record<string, string> = {};
	if (!headers) {
		return out;
	}
	if (headers instanceof Headers) {
		headers.forEach((value, key) => { out[key] = value; });
	} else if (Array.isArray(headers)) {
		for (const [key, value] of headers) { out[key] = value; }
	} else {
		for (const [key, value] of Object.entries(headers)) { out[key] = value; }
	}
	return out;
}

/** Normalizes any `BodyInit` to a string (the SDK sends JSON string bodies). */
async function bodyToString(body: BodyInit | null | undefined): Promise<string | null> {
	if (body == null) {
		return null;
	}
	if (typeof body === 'string') {
		return body;
	}
	// Normalize Blob / ArrayBuffer / typed-array bodies via a throwaway Response.
	return new Response(body).text();
}

// Statuses whose Response must have a null body — constructing one with a body throws.
const NULL_BODY_STATUS = new Set([204, 205, 304]);

/** A message of the Rust `anthropic_fetch_stream` command (`FetchStreamEvent` in `http.rs`). */
export type FetchStreamEvent =
	| { event: 'head'; data: { status: number; headers: Record<string, string> } }
	| { event: 'chunk'; data: { text: string } }
	| { event: 'end' };

/**
 * Creates the Tauri `Channel` passed to `anthropic_fetch_stream` and routes
 * its messages to `onMessage`. Injected (like `invoke`) because
 * `@tauri-apps/api` is ESM-only and cannot load in the unit tests.
 */
export type StreamChannelFactory = (onMessage: (event: FetchStreamEvent) => void) => unknown;

/** True for a request the SDK sends as a stream (`"stream": true` in the JSON body). */
function isStreamingRequest(body: string | null): boolean {
	if (!body) {
		return false;
	}
	try {
		return (JSON.parse(body) as { stream?: unknown }).stream === true;
	} catch {
		return false;
	}
}

function asError(err: unknown): Error {
	return err instanceof Error ? err : new Error(String(err));
}

interface NativeRequest {
	url: string;
	method: string;
	headers: Record<string, string>;
	body: string | null;
	requestId: string;
}

/**
 * Streaming path (VERBA-66): resolves with the `Response` as soon as the
 * native side reports status and headers, then feeds the body chunk by chunk,
 * so the SDK's stream (and the HUD's character count) sees the answer as it
 * arrives. A failure before the headers rejects (the SDK reports a
 * connection error, which keeps the offline fallback working); after them it
 * errors the body with a `CleanupConnectionError` (core unwraps it, so the
 * fallback works mid-answer too). An abort cancels the native request and
 * ends the stream.
 */
function streamingFetch(
	invoke: InvokeFn,
	openChannel: StreamChannelFactory,
	request: NativeRequest,
	signal: AbortSignal | undefined,
): Promise<Response> {
	return new Promise<Response>((resolve, reject) => {
		let body: ReadableStreamDefaultController<Uint8Array> | null = null;
		/** The `Response` was handed out: from now on failures go to its body. */
		let responded = false;
		let done = false;
		const encoder = new TextEncoder();

		// Stops the native request (`cancel_request` for this id, see the
		// non-streaming path); a no-op once Rust has finished it.
		const cancelNative = (): void => {
			void invoke('cancel_request', { requestId: request.requestId }).catch(() => {});
		};
		// Ends this request for good. The abort listener goes only here, not
		// when `invoke` settles: channel messages travel apart from the invoke
		// response and may still be pending, and an abort must reach them.
		const finish = (): void => {
			done = true;
			signal?.removeEventListener('abort', onAbort);
		};

		const fail = (err: unknown): void => {
			if (done) { return; }
			finish();
			cancelNative();
			if (!responded) {
				reject(err);
				return;
			}
			// After the headers a native failure means the connection broke
			// mid-answer: say so in core's terms, so it still counts as "Claude
			// unreachable" (offline fallback) — the SDK would otherwise turn it
			// into a generic error. An abort stays an AbortError.
			const bodyError = asError(err).name === 'AbortError'
				? asError(err)
				: new CleanupConnectionError(asError(err).message, { cause: err });
			try { body?.error(bodyError); } catch { /* already closed */ }
		};

		const onAbort = (): void => fail(new DOMException('The operation was aborted.', 'AbortError'));
		signal?.addEventListener('abort', onAbort, { once: true });

		const channel = openChannel((message) => {
			if (done) { return; }
			// A throw here (a status `Response` refuses, a stream the reader
			// already cancelled) would leave Tauri's channel stuck on this
			// message and the request hanging until the cleanup timeout.
			try {
				switch (message.event) {
					case 'head': {
						if (responded) { return; }
						const { status, headers } = message.data;
						const stream = NULL_BODY_STATUS.has(status)
							? null
							// `start` runs synchronously, so `body` is set before the resolve.
							: new ReadableStream<Uint8Array>({
								start(controller) { body = controller; },
								// The reader gave up (e.g. the SDK stopped reading): stop Rust too.
								cancel() { if (!done) { finish(); cancelNative(); } },
							});
						const response = new Response(stream, { status, headers });
						responded = true;
						if (!stream) { finish(); }
						resolve(response);
						break;
					}
					case 'chunk':
						body?.enqueue(encoder.encode(message.data.text));
						break;
					case 'end':
						finish();
						body?.close();
						break;
				}
			} catch (err) {
				console.warn('[Verba] streamed Anthropic response failed:', err);
				fail(err);
			}
		});

		invoke<void>('anthropic_fetch_stream', { request, onEvent: channel })
			// Success needs no action: the `end` message closes the body.
			.catch((err: unknown) => fail(err));
	});
}

/**
 * A `fetch`-compatible function that routes Anthropic HTTPS requests through the
 * Rust `anthropic_fetch` command (native `reqwest`) instead of the WKWebView's
 * `fetch`. Empirically, in the production build the webview runs on a `tauri://`
 * origin and a `fetch` to api.anthropic.com from there never completes, freezing
 * cleanup — while under `macos-dev` (origin `http://localhost:1420`) it works.
 * The exact cause is unconfirmed (most likely the cross-origin preflight from a
 * non-`http` origin); the fix is to leave the webview transport. The native path
 * has no origin and its own 30s timeout. Transcription uses a native `reqwest`
 * path too (`deepgram_transcribe`), for a different underlying reason.
 *
 * Cancellation is real, not best-effort (TF-521): an already-aborted signal is
 * honored *before* dispatch, and a mid-flight abort fires the `cancel_request`
 * command with the id minted here, which cancels the token the native
 * `anthropic_fetch` is `select!`ing on and stops the in-flight reqwest — so a
 * timeout no longer bills Anthropic for a result already discarded. The abort
 * listener is torn down once the request settles.
 *
 * With `openChannel`, a streamed request (`"stream": true`, the cleanup's
 * `processStreaming`) goes through `anthropic_fetch_stream` instead and its
 * body arrives piece by piece (VERBA-66); every other request is unchanged.
 */
export function createAnthropicTauriFetch(invoke: InvokeFn, openChannel?: StreamChannelFactory): FetchFn {
	return async (input, init) => {
		const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
		if (signal?.aborted) {
			throw new DOMException('The operation was aborted.', 'AbortError');
		}

		const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
		const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
		const headers = headersToRecord(init?.headers ?? (input instanceof Request ? input.headers : undefined));
		const body = await bodyToString(init?.body);

		const requestId = crypto.randomUUID();
		if (openChannel && isStreamingRequest(body)) {
			return streamingFetch(invoke, openChannel, { url, method, headers, body, requestId }, signal);
		}
		// A dispatched Tauri `invoke` can't be cancelled, so on abort we instead
		// fire `cancel_request(requestId)`; the native command cancels the token
		// it's `select!`ing on and stops the reqwest. Fire-and-forget: the request
		// we're abandoning may reject as a result, which the caller already
		// tolerates (withCleanupTimeout has moved on).
		const onAbort = (): void => { void invoke('cancel_request', { requestId }).catch(() => {}); };
		signal?.addEventListener('abort', onAbort, { once: true });

		try {
			const res = await invoke<RustHttpResponse>('anthropic_fetch', {
				request: { url, method, headers, body, requestId },
			});

			return new Response(NULL_BODY_STATUS.has(res.status) ? null : res.body, {
				status: res.status,
				headers: res.headers,
			});
		} finally {
			// Drop the listener so a later abort of a reused signal can't fire a
			// stray cancel_request against an id whose request already settled.
			signal?.removeEventListener('abort', onAbort);
		}
	};
}
