import { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';

import type { LoadedConfig, ReadText } from './configFile';
import { validateAudioFile } from './audioFile';
import { loadGlossary } from './glossary';
import type { HistoryReader } from './history';
import type { KeyName } from './secrets';
import { transcribeAudio, type Cleanup, type Transcriber } from './transcribe';

export interface ServerDeps {
	version: string;
	/** Read per call, so config edits apply without a restart. */
	loadConfig(): Promise<LoadedConfig>;
	readText: ReadText;
	/** Fresh instances per verba_transcribe call: transcribeAudio sets language,
	 *  glossary and expansions on them, and core reads those only after awaiting
	 *  the key, so shared instances would leak settings between parallel calls. */
	createTranscriber(): Transcriber;
	createCleanup(): Cleanup;
	/**
	 * The local cleanup (VERBA-15, Ollama on 127.0.0.1) for `cleanup.provider:
	 * "local"`. Absent: such a call skips the cleanup (never Claude instead).
	 */
	createLocalCleanup?(model: string): Cleanup;
	/** Present only with `mcp.exposeHistory: true` (opt-in); else no history tools. */
	history?: HistoryReader;
	/** Scrubs known key values from any text leaving the process. */
	redact(text: string): string;
	/** Validates an agent-supplied audio path; injectable for tests. */
	validateAudio?: (input: string) => Promise<string>;
	transcribeTimeoutMs?: number;
	cleanupTimeoutMs?: number;
	/** See `TranscribeDeps.prepareKeys`: reads keys before the timeouts start. */
	prepareKeys?: (names: KeyName[]) => Promise<Set<KeyName>>;
}

type ToolResult = { content: { type: 'text'; text: string }[]; isError?: boolean };

const absolutePath = z.string().min(1).describe('Absolute path');

export const TOOL_NAMES = {
	transcribe: 'verba_transcribe',
	listTemplates: 'verba_list_templates',
	glossary: 'verba_get_glossary',
	listHistory: 'verba_list_history',
	searchHistory: 'verba_search_history',
} as const;

/**
 * Builds the Verba MCP server. Every tool returns text to the calling agent;
 * none types, pastes or delivers anywhere (that is the dictation flow's job).
 */
export function createServer(deps: ServerDeps): McpServer {
	const server = new McpServer({ name: 'verba', version: deps.version });

	const ok = (value: unknown): ToolResult => ({
		content: [{ type: 'text', text: deps.redact(JSON.stringify(value, null, 2)) }],
	});
	const fail = (err: unknown): ToolResult => ({
		content: [{ type: 'text', text: deps.redact(err instanceof Error ? err.message : String(err)) }],
		isError: true,
	});
	const guarded = <A>(fn: (args: A) => Promise<unknown>) => async (args: A): Promise<ToolResult> => {
		try {
			return ok(await fn(args));
		} catch (err) {
			return fail(err);
		}
	};

	server.registerTool(
		TOOL_NAMES.listTemplates,
		{
			description: 'List the Verba cleanup templates (from ~/.config/verba/config.json or the bundled defaults) and the active one.',
			inputSchema: z.object({}),
			annotations: { readOnlyHint: true, openWorldHint: false },
		},
		guarded(async () => {
			const { config, warnings } = await deps.loadConfig();
			return {
				active: config.activeTemplate.name,
				templates: config.templates.map((t) => ({ name: t.name, contextAware: !!t.contextAware, outputLanguage: t.outputLanguage })),
				warnings,
			};
		}),
	);

	server.registerTool(
		TOOL_NAMES.glossary,
		{
			description: 'Get the Verba glossary: global terms from ~/.config/verba/config.json plus the project terms from .verba-glossary.json in projectRoot.',
			inputSchema: z.object({ projectRoot: absolutePath.optional().describe('Absolute path of the project root containing .verba-glossary.json') }),
			annotations: { readOnlyHint: true, openWorldHint: false },
		},
		guarded(async ({ projectRoot }: { projectRoot?: string }) => {
			const { config, warnings } = await deps.loadConfig();
			const result = await loadGlossary(config.glossaryEntries, projectRoot, deps.readText);
			return { ...result, warnings: [...warnings, ...result.warnings] };
		}),
	);

	server.registerTool(
		TOOL_NAMES.transcribe,
		{
			description:
				'Transcribe an audio file with Deepgram Nova-3 and clean it up with Claude using a Verba template. Uses the user\'s own API keys (costs apply). Returns the text; it does not insert it anywhere.',
			inputSchema: z.object({
				path: absolutePath.describe('Absolute path of the audio file (.wav, .mp3, .m4a, .mp4, .ogg, .opus, .flac, .webm; max 100 MB)'),
				template: z.string().min(1).optional().describe('Template name (see verba_list_templates); default: the active template'),
				cleanup: z.boolean().optional().describe('false returns the raw transcript without the Claude cleanup'),
				language: z.string().min(1).optional().describe('Language of this audio, e.g. "de", "en-US", or "multi"/"auto" (auto-detect); used for transcription and cleanup, overriding config.json'),
				projectRoot: absolutePath.optional().describe('Project root whose .verba-glossary.json is added to the glossary'),
			}),
			annotations: { readOnlyHint: true, openWorldHint: true },
		},
		guarded(async (args: { path: string; template?: string; cleanup?: boolean; language?: string; projectRoot?: string }) => {
			const file = await (deps.validateAudio ?? validateAudioFile)(args.path);
			const { config, warnings } = await deps.loadConfig();
			const glossary = await loadGlossary(config.glossaryEntries, args.projectRoot, deps.readText);
			const result = await transcribeAudio(
				{ file, template: args.template, cleanup: args.cleanup, language: args.language },
				{
					config,
					glossary: glossary.merged,
					transcriber: deps.createTranscriber(),
					cleanup: deps.createCleanup(),
					localCleanup: deps.createLocalCleanup?.(config.cleanupLocalModel),
					transcribeTimeoutMs: deps.transcribeTimeoutMs,
					cleanupTimeoutMs: deps.cleanupTimeoutMs,
					prepareKeys: deps.prepareKeys,
				},
			);
			return { ...result, warnings: [...warnings, ...glossary.warnings, ...result.warnings] };
		}),
	);

	const history = deps.history;
	if (history) {
		const page = {
			limit: z.number().int().min(1).max(100).optional().describe('Entries per page (default 20, max 100)'),
			offset: z.number().int().min(0).optional().describe('Entries to skip (default 0)'),
		};
		server.registerTool(
			TOOL_NAMES.listHistory,
			{
				description: 'List recent dictations from the Verba macOS app history, newest first.',
				inputSchema: z.object(page),
				annotations: { readOnlyHint: true, openWorldHint: false },
			},
			guarded(async ({ limit, offset }: { limit?: number; offset?: number }) => history.list(limit ?? 20, offset ?? 0)),
		);
		server.registerTool(
			TOOL_NAMES.searchHistory,
			{
				description: 'Full-text search in the Verba macOS dictation history (raw transcript and cleaned text, substring match), newest first.',
				inputSchema: z.object({ query: z.string().min(1).max(500).describe('Text to find (taken literally, no query syntax)'), ...page }),
				annotations: { readOnlyHint: true, openWorldHint: false },
			},
			guarded(async ({ query, limit, offset }: { query: string; limit?: number; offset?: number }) =>
				history.search(query, limit ?? 20, offset ?? 0)),
		);
	}

	return server;
}
