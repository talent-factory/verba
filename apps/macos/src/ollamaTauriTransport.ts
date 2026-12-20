import { LocalCleanupUnavailableError, type OllamaHttpResponse, type OllamaTransport } from '@verba/core';
import type { InvokeFn } from './controller';

/**
 * Error prefix of the native `ollama_request` when Ollama is not reachable.
 * Keep in sync with `OLLAMA_UNREACHABLE` in `../src-tauri/src/ollama.rs` (a Rust test checks this file).
 */
export const OLLAMA_UNREACHABLE = 'ollama_unreachable';

function abortError(): Error {
	return new DOMException('The operation was aborted.', 'AbortError');
}

/**
 * Core's {@link OllamaTransport} over the native `ollama_request` command
 * (VERBA-15): the host is fixed to the loopback address in Rust. An abort
 * fires `cancel_request`, so a cleanup timeout stops the local run too.
 */
export function createOllamaTauriTransport(invoke: InvokeFn): OllamaTransport {
	const call = async (path: string, body: string | undefined, signal?: AbortSignal): Promise<OllamaHttpResponse> => {
		if (signal?.aborted) { throw abortError(); }
		const requestId = crypto.randomUUID();
		const onAbort = (): void => {
			// A failed cancel leaves the native request running up to its own timeout; say so.
			void invoke('cancel_request', { requestId }).catch((err: unknown) => {
				console.warn('[Verba] ollama cancel_request failed:', err);
			});
		};
		signal?.addEventListener('abort', onAbort, { once: true });
		try {
			return await invoke<OllamaHttpResponse>('ollama_request', { request: { path, body, requestId } });
		} catch (err) {
			if (signal?.aborted) { throw abortError(); }
			const message = err instanceof Error ? err.message : String(err);
			if (message.startsWith(OLLAMA_UNREACHABLE)) {
				throw new LocalCleanupUnavailableError(message.slice(OLLAMA_UNREACHABLE.length).replace(/^:\s*/, ''));
			}
			throw new Error(message);
		} finally {
			signal?.removeEventListener('abort', onAbort);
		}
	};
	return {
		post: (path, body, signal) => call(path, JSON.stringify(body), signal),
		get: (path, signal) => call(path, undefined, signal),
	};
}
