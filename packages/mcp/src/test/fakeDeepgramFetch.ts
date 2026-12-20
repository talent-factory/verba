/**
 * Replaces `globalThis.fetch` with a fake Deepgram pre-recorded endpoint, so the
 * real `@deepgram/sdk` client runs end to end without network or API key.
 *
 * In-process tests call {@link installFakeDeepgramFetch}; CLI process tests
 * preload this compiled file with `node --require`, which installs it at once.
 * The fake answers `/v1/listen` with a transcript naming how many audio bytes
 * arrived, so a test sees that the file content was actually sent.
 */

export interface FakeDeepgramCall {
	url: string;
	bytes: number;
}

function bodyBytes(body: unknown): number {
	if (body instanceof ArrayBuffer) { return body.byteLength; }
	if (ArrayBuffer.isView(body)) { return body.byteLength; }
	if (typeof body === 'string') { return Buffer.byteLength(body); }
	return -1;
}

/** Installs the fake and returns the recorded calls plus a restore function. */
export function installFakeDeepgramFetch(): { calls: FakeDeepgramCall[]; restore: () => void } {
	const original = globalThis.fetch;
	const calls: FakeDeepgramCall[] = [];
	globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
		const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
		if (!/\/v1\/listen/.test(url)) {
			return new Response(JSON.stringify({ err_msg: `fake Deepgram: unexpected URL ${url}` }), { status: 404 });
		}
		const bytes = bodyBytes(init?.body);
		calls.push({ url, bytes });
		const body = {
			metadata: { request_id: 'fake' },
			results: { channels: [{ alternatives: [{ transcript: `fake transcript of ${bytes} bytes` }] }] },
		};
		return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
	}) as typeof fetch;
	return { calls, restore: () => { globalThis.fetch = original; } };
}

// Preloaded via `node --require` by the CLI process tests (which set this env).
if (process.env.VERBA_MCP_FAKE_DEEPGRAM === '1') {
	installFakeDeepgramFetch();
}
