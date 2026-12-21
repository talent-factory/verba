/**
 * Glossary helpers shared by the hosts and the MCP server.
 *
 * A glossary is a list of protected terms (Deepgram keyterms, whisper.cpp
 * initial prompt, Claude cleanup instruction). Global terms come from the host
 * config, project terms from a `.verba-glossary.json` in the project root.
 *
 * VERBA-70: an entry is either a plain string or `{ "term": "…", "important":
 * true }`. Deepgram's `keyterm` takes no weights, so "important" means
 * priority: important terms are listed first and are therefore the last to
 * be dropped when a host truncates the list to a token budget.
 */

/** File name of the project-specific glossary in a project/workspace root. */
export const PROJECT_GLOSSARY_FILE = '.verba-glossary.json';

/** One glossary entry as written in a config or glossary file. */
export type GlossaryEntry = string | { term: string; important?: boolean };

/** A normalized glossary entry. */
export interface GlossaryTerm {
	term: string;
	important: boolean;
}

/** Result of parsing a `.verba-glossary.json` file. */
export interface ParsedGlossaryFile {
	/** Terms in priority order (important first), deduplicated. */
	terms: string[];
	/** The valid entries in file order, with their `important` flag. */
	entries: GlossaryTerm[];
	/** Set when the content was unusable; `terms` is then empty. */
	warning?: string;
}

/**
 * Normalizes one raw entry. Returns `undefined` for anything that is neither
 * a non-blank string nor an object with a non-blank string `term`. A
 * non-boolean `important` counts as not important.
 */
export function toGlossaryTerm(raw: unknown): GlossaryTerm | undefined {
	if (typeof raw === 'string') {
		const term = raw.trim();
		return term ? { term, important: false } : undefined;
	}
	if (typeof raw === 'object' && raw !== null && !Array.isArray(raw)) {
		const { term, important } = raw as { term?: unknown; important?: unknown };
		if (typeof term === 'string' && term.trim() !== '') {
			return { term: term.trim(), important: important === true };
		}
	}
	return undefined;
}

/** Valid entries of a raw glossary value; invalid elements are dropped, a non-array yields none. */
export function parseGlossaryEntries(raw: unknown): GlossaryTerm[] {
	if (!Array.isArray(raw)) {
		return [];
	}
	return raw.map(toGlossaryTerm).filter((t): t is GlossaryTerm => t !== undefined);
}

/**
 * The terms in priority order: deduplicated (a term marked important in any
 * occurrence is important), important terms first, otherwise in the order
 * given.
 */
export function prioritizeGlossary(entries: readonly (string | GlossaryTerm)[]): string[] {
	const important = new Map<string, boolean>();
	for (const e of entries) {
		const t = typeof e === 'string' ? toGlossaryTerm(e) : e;
		if (t) {
			important.set(t.term, (important.get(t.term) ?? false) || t.important);
		}
	}
	const terms = [...important.keys()];
	return [...terms.filter(t => important.get(t)), ...terms.filter(t => !important.get(t))];
}

/**
 * Parses the content of a `.verba-glossary.json`. Never throws: invalid JSON or
 * a non-array yields no terms plus a warning; invalid and blank entries are
 * dropped per element.
 */
export function parseGlossaryFile(content: string): ParsedGlossaryFile {
	let parsed: unknown;
	try {
		parsed = JSON.parse(content);
	} catch {
		return { terms: [], entries: [], warning: `${PROJECT_GLOSSARY_FILE}: invalid JSON syntax` };
	}
	if (!Array.isArray(parsed)) {
		return {
			terms: [],
			entries: [],
			warning: `${PROJECT_GLOSSARY_FILE} must be a JSON array of strings or {"term", "important"} objects (e.g. ["term1", {"term": "term2", "important": true}])`,
		};
	}
	const entries = parseGlossaryEntries(parsed);
	return { terms: prioritizeGlossary(entries), entries };
}

/**
 * Merges project and global terms into one priority-ordered list: important
 * terms first (from either source), and within the same priority global terms
 * before project terms. A term present in both keeps its global position and
 * is important if either source marks it.
 *
 * Global terms go first because the user maintains them by hand, while a
 * project glossary is often generated (`dictation.generateGlossary`) and runs
 * to hundreds of code symbols. Deepgram's keyterm budget (`truncateKeyterms`)
 * cuts from the end, so a large project file must not push the user's own
 * terms out (VERBA-75). Project terms that must survive are marked important.
 */
export function mergeGlossary(
	projectTerms: readonly (string | GlossaryTerm)[],
	globalTerms: readonly (string | GlossaryTerm)[],
): string[] {
	return prioritizeGlossary([...globalTerms, ...projectTerms]);
}
