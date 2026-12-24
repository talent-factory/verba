import { format } from 'node:util';

/**
 * Side-effect module: MUST be the first import of `cli.ts`.
 *
 * In stdio mode stdout is the MCP protocol channel, and a single stray line
 * corrupts it. `@verba/core` logs with `console.log` (e.g. transcript
 * excerpts in `deepgramProvider.ts`/`cleanupService.ts`), so every console
 * method that writes to stdout is redirected to stderr here. The transport
 * writes through `process.stdout.write`, which stays untouched.
 *
 * Those excerpts are dictated content, and stderr of the app-hosted server
 * ends up in `mcp.log` on disk, so {@link scrubTranscriptExcerpt} drops them
 * and keeps only the length and language (VERBA-55).
 *
 * Import order decides, not statement order: an import is evaluated before the
 * importing module's body, so this guard runs before core is loaded.
 */

/**
 * Core's log lines that end in transcript text: `[Verba] Deepgram raw response
 * (…): <text>`, `[Verba] Claude response (…): <text>` and `[Verba] Claude
 * streaming response (…): <text>`. The text may span several lines.
 */
const TRANSCRIPT_EXCERPT = /^(\[Verba\] (?:Deepgram raw response|Claude (?:streaming )?response) \([^)]*\)):[\s\S]*$/;

/** Replaces the transcript text of core's excerpt log lines; other text is returned as is. */
export function scrubTranscriptExcerpt(text: string): string {
	return text.replace(TRANSCRIPT_EXCERPT, '$1: [transcript omitted]');
}

const toStderr = (...args: unknown[]): void => console.error(scrubTranscriptExcerpt(format(...args)));
console.log = toStderr;
console.info = toStderr;
console.debug = toStderr;
console.trace = toStderr;
console.dir = toStderr;
console.table = toStderr;
