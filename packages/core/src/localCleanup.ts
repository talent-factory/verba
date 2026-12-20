import type { PipelineContext } from './pipeline';
import type { Notifier } from './adapters';
import { buildCleanupPrompt, stripOuterCodeFence, type Expansion } from './cleanupService';
import { DEFAULT_LOCAL_CLEANUP_MODEL, DEFAULT_TEMPLATES } from './config';

/**
 * Local cleanup through Ollama (VERBA-15): the same prompt as the Claude
 * cleanup, run by a small model on this machine. Measured on the fixed testset
 * in `packages/core/eval/` (19/24 vs. Claude's 24/24), so hosts must say in
 * their UI that only the simplified local cleanup is active.
 */

/** Ollama's default address; loopback only, so a local cleanup never leaves the machine. */
export const OLLAMA_DEFAULT_URL = 'http://127.0.0.1:11434';

/** `cleanup.provider` values. `claude` is the default. */
export type CleanupProviderKind = 'claude' | 'local';

/**
 * `cleanup.provider` → the provider; `undefined` for anything else (a typo).
 * Callers must not default an unknown value to the cloud: a user who meant
 * `local` must not have the transcript sent to Anthropic.
 */
export function cleanupProviderKind(configured: unknown): CleanupProviderKind | undefined {
	return configured === 'claude' || configured === 'local' ? configured : undefined;
}

/** Ollama is not running or not reachable at its loopback address. */
export class LocalCleanupUnavailableError extends Error {
	constructor(detail: string) {
		super(`Local cleanup unavailable: Ollama is not reachable (${detail}). Start Ollama or switch the cleanup back to Claude.`);
		this.name = 'LocalCleanupUnavailableError';
	}
}

/** Ollama runs, but the configured model is not installed. */
export class LocalCleanupModelMissingError extends Error {
	constructor(readonly model: string) {
		super(`Local cleanup model "${model}" is not installed in Ollama. Run: ollama pull ${model}`);
		this.name = 'LocalCleanupModelMissingError';
	}
}

/** One `/api/chat` request body (non-streaming). */
export interface OllamaChatRequest {
	model: string;
	stream: false;
	think: false;
	keep_alive: string;
	options: { temperature: number; num_ctx: number };
	messages: { role: 'system' | 'user'; content: string }[];
}

/** The answer of an Ollama HTTP call: status and raw body text. */
export interface OllamaHttpResponse {
	status: number;
	body: string;
}

/**
 * Minimal transport to Ollama. Hosts differ: VS Code (Node) can `fetch`
 * directly ({@link fetchOllamaTransport}); the macOS WebView goes through a
 * native command restricted to the loopback address. `post`/`get` throw
 * {@link LocalCleanupUnavailableError} when Ollama cannot be reached and an
 * `AbortError` when `signal` fires.
 */
export interface OllamaTransport {
	post(path: '/api/chat', body: OllamaChatRequest, signal?: AbortSignal): Promise<OllamaHttpResponse>;
	get(path: '/api/tags', signal?: AbortSignal): Promise<OllamaHttpResponse>;
}

/** An {@link OllamaTransport} over `fetch` (Node 18+ / VS Code). */
export function fetchOllamaTransport(
	baseUrl: string = OLLAMA_DEFAULT_URL,
	fetchFn: typeof fetch = fetch,
): OllamaTransport {
	const call = async (path: string, init: RequestInit): Promise<OllamaHttpResponse> => {
		let res: Response;
		try {
			res = await fetchFn(`${baseUrl}${path}`, init);
		} catch (err) {
			if (err instanceof Error && err.name === 'AbortError') { throw err; }
			throw new LocalCleanupUnavailableError(err instanceof Error ? err.message : String(err));
		}
		return { status: res.status, body: await res.text() };
	};
	return {
		post: (path, body, signal) => call(path, {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify(body),
			signal,
		}),
		get: (path, signal) => call(path, { method: 'GET', signal }),
	};
}

/** Ollama lists `qwen3` as `qwen3:latest`; compare names in that form. */
export function normalizeOllamaModel(name: string): string {
	const trimmed = name.trim();
	return trimmed.includes(':') ? trimmed : `${trimmed}:latest`;
}

/**
 * Drops reasoning a thinking model may emit despite `think: false`: closed
 * `<think>…</think>` blocks, and an unclosed one (then nothing usable is left).
 */
export function stripThinking(text: string): string {
	const closed = text.replace(/<think>[\s\S]*?<\/think>/gi, '');
	const open = closed.search(/<think>/i);
	return (open === -1 ? closed : closed.slice(0, open)).trim();
}

/**
 * True when a plain cleanup (no template or Freitext, no selection) came back far longer
 * than the transcript: a small model answered or executed the dictation
 * ("write a poem about cats") instead of cleaning it. Cleaning only shortens or
 * keeps the length; voice commands and expansions add a little.
 */
export function looksLikeAnAnswer(input: string, output: string): boolean {
	return output.length > input.length * 2 + 40;
}

/** The bundled "Freitext" prompt: a plain cleanup, unlike the other templates,
 *  which may legitimately expand the dictation. */
const PLAIN_CLEANUP_PROMPT = DEFAULT_TEMPLATES.find(t => t.name === 'Freitext')?.prompt;

/** True when the context asks for a plain cleanup (no template, or the bundled
 *  "Freitext" one, which both hosts always pass via `cleanupContextFor`). */
export function isPlainCleanup(context?: PipelineContext): boolean {
	return !context?.templatePrompt || context.templatePrompt === PLAIN_CLEANUP_PROMPT;
}

/**
 * Cleans a transcript with a local model through Ollama. Same prompt as
 * `CleanupService` (via {@link buildCleanupPrompt}), no API key, no cost.
 * Never falls back to the cloud: an unreachable Ollama or a missing model is
 * an error the host reports (and then delivers the raw transcript).
 */
export class LocalCleanupService {
	readonly name = 'Local Text Cleanup';
	private glossary: string[] = [];
	private expansions: Expansion[] = [];

	constructor(
		private readonly transport: OllamaTransport,
		private model: string = DEFAULT_LOCAL_CLEANUP_MODEL,
		private readonly notifier?: Notifier,
	) {}

	setModel(model: string): void { this.model = model; }
	getModel(): string { return this.model; }
	setGlossary(terms: string[]): void { this.glossary = [...terms]; }
	setExpansions(expansions: Expansion[]): void { this.expansions = [...expansions]; }

	/** True when Ollama answers and has the configured model installed. Never throws. */
	async isReady(signal?: AbortSignal): Promise<boolean> {
		try {
			const res = await this.transport.get('/api/tags', signal);
			if (res.status !== 200) { return false; }
			const models = (JSON.parse(res.body) as { models?: { name?: string }[] }).models ?? [];
			const wanted = normalizeOllamaModel(this.model);
			return models.some(m => typeof m.name === 'string' && normalizeOllamaModel(m.name) === wanted);
		} catch {
			return false;
		}
	}

	/**
	 * Loads the model into memory ahead of the first dictation (an empty chat
	 * request, Ollama's documented preload). Best effort: failures are logged.
	 */
	async preload(): Promise<void> {
		try {
			await this.transport.post('/api/chat', this.request([]));
		} catch (err) {
			console.warn(`[Verba] local cleanup preload failed: ${err instanceof Error ? err.message : String(err)}`);
		}
	}

	async process(input: string, context?: PipelineContext, signal?: AbortSignal): Promise<string> {
		const { systemPrompt, userMessage } = buildCleanupPrompt(input, context, this.glossary, this.expansions);
		const res = await this.transport.post('/api/chat', this.request([
			{ role: 'system', content: systemPrompt },
			{ role: 'user', content: userMessage },
		]), signal);
		if (res.status === 404 && /not found/i.test(res.body)) {
			throw new LocalCleanupModelMissingError(this.model);
		}
		if (res.status !== 200) {
			throw new Error(`Local cleanup failed: Ollama answered HTTP ${res.status}: ${res.body.slice(0, 200)}`);
		}
		let content: unknown;
		try {
			content = (JSON.parse(res.body) as { message?: { content?: unknown } }).message?.content;
		} catch {
			throw new Error('Local cleanup failed: Ollama sent an unreadable answer.');
		}
		const text = stripOuterCodeFence(stripThinking(typeof content === 'string' ? content : '')).trim();
		console.log(`[Verba] local cleanup (${this.model}, ${text.length} chars)`);

		const hasSelection = !!context?.selectedText;
		if (!text) {
			if (hasSelection) {
				throw new Error('Local cleanup returned an empty response. Your selection was not modified.');
			}
			this.notifier?.warn('Verba: Local cleanup returned an empty response. Inserting raw transcript instead.');
			return input;
		}
		if (isPlainCleanup(context) && !hasSelection && looksLikeAnAnswer(input, text)) {
			console.warn(`[Verba] local cleanup output is ${text.length} chars for a ${input.length}-char transcript; using the raw transcript`);
			this.notifier?.warn('Verba: The local model answered the dictation instead of cleaning it. Inserting raw transcript instead.');
			return input;
		}
		return text;
	}

	private request(messages: OllamaChatRequest['messages']): OllamaChatRequest {
		return {
			model: this.model,
			stream: false,
			think: false,
			keep_alive: '15m',
			// Deterministic cleanup; 8k context holds the agent template plus code snippets.
			options: { temperature: 0, num_ctx: 8192 },
			messages,
		};
	}
}
