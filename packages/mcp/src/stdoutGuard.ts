/**
 * Side-effect module: MUST be the first import of `cli.ts`.
 *
 * In stdio mode stdout is the MCP protocol channel, and a single stray line
 * corrupts it. `@verba/core` logs with `console.log` (e.g. transcript
 * excerpts in `deepgramProvider.ts`/`cleanupService.ts`), so every console
 * method that writes to stdout is redirected to stderr here. The transport
 * writes through `process.stdout.write`, which stays untouched.
 *
 * Import order decides, not statement order: an import is evaluated before the
 * importing module's body, so this guard runs before core is loaded.
 */
const toStderr = (...args: unknown[]): void => console.error(...args);
console.log = toStderr;
console.info = toStderr;
console.debug = toStderr;
console.trace = toStderr;
console.dir = toStderr;
console.table = toStderr;

export {};
