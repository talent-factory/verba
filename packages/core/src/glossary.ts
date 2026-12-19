/**
 * Glossary helpers shared by the hosts and the MCP server.
 *
 * A glossary is a list of protected terms (Deepgram keyterms + Claude cleanup
 * instruction). Global terms come from the host config, project terms from a
 * `.verba-glossary.json` (a JSON array of strings) in the project root.
 */

/** File name of the project-specific glossary in a project/workspace root. */
export const PROJECT_GLOSSARY_FILE = '.verba-glossary.json';

/** Result of parsing a `.verba-glossary.json` file. */
export interface ParsedGlossaryFile {
	terms: string[];
	/** Set when the content was unusable; `terms` is then empty. */
	warning?: string;
}

/**
 * Parses the content of a `.verba-glossary.json`. Never throws: invalid JSON or
 * a non-array yields no terms plus a warning; non-string and blank entries are
 * dropped per element.
 */
export function parseGlossaryFile(content: string): ParsedGlossaryFile {
	let parsed: unknown;
	try {
		parsed = JSON.parse(content);
	} catch {
		return { terms: [], warning: `${PROJECT_GLOSSARY_FILE}: invalid JSON syntax` };
	}
	if (!Array.isArray(parsed)) {
		return {
			terms: [],
			warning: `${PROJECT_GLOSSARY_FILE} must be a JSON array of strings (e.g. ["term1", "term2"])`,
		};
	}
	return { terms: parsed.filter((t): t is string => typeof t === 'string' && t.trim() !== '') };
}

/**
 * Merges project and global terms, deduplicating. Project terms come first, so
 * a term present in both keeps its project position.
 */
export function mergeGlossary(projectTerms: readonly string[], globalTerms: readonly string[]): string[] {
	return [...new Set([...projectTerms, ...globalTerms])];
}
