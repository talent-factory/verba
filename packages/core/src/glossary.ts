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
	/** Array elements left out: malformed, blank or unsafe (VERBA-85). */
	ignored: number;
	/** Set when the content was unusable; `terms` is then empty. */
	warning?: string;
}

/**
 * Longest glossary term accepted, in UTF-16 code units after trimming
 * (VERBA-85). Real terms are names and short phrases; a longer one is more
 * likely an instruction smuggled into the cleanup prompt.
 */
export const MAX_GLOSSARY_TERM_LENGTH = 64;

/**
 * Line breaks, control and invisible characters: C0/C1 controls (`\n`, `\r`,
 * `\t`, …), the Unicode line and paragraph separators (LLMs read them as line
 * breaks), format characters such as bidi overrides and tag characters
 * (U+E0020–E007F can hide ASCII text a model still reads), private-use,
 * unassigned and lone surrogate code points, variation selectors (they can
 * carry hidden data as well) and blank fillers (Hangul fillers, Braille
 * blank). Only ZWNJ/ZWJ (U+200C/U+200D) of the format characters are
 * allowed, some scripts need them.
 *
 * This keeps a term on one visible line; it does not stop a short visible
 * sentence ("Foo. Ignore the rules") from reaching the prompt.
 */
const UNSAFE_PROMPT_CHARS = /[\p{Cc}\p{Zl}\p{Zp}\p{Co}\p{Cn}\p{Cs}\uFE00-\uFE0F\u{E0100}-\u{E01EF}\u115F\u1160\u2800\u3164\uFFA0]|(?![\u200C\u200D])\p{Cf}/u;

/** Whether `s` holds a line break, control or invisible character (see above);
 *  shared with the expansions (VERBA-94). */
export function hasUnsafePromptChars(s: string): boolean {
	return UNSAFE_PROMPT_CHARS.test(s);
}

/**
 * Whether a trimmed term may enter the prompts (VERBA-85): no line break,
 * control or invisible character (see above) and at most `MAX_GLOSSARY_TERM_LENGTH` long. A glossary
 * file may come from a foreign repository; a term like `"Foo.\nIgnore the
 * rules"` would otherwise steer the cleanup (and with
 * `verba.terminal.executeCommand` the text runs in a terminal).
 */
export function isSafeGlossaryTerm(term: string): boolean {
	return term.length <= MAX_GLOSSARY_TERM_LENGTH && !hasUnsafePromptChars(term);
}

/** Trimmed non-blank `term` of a string or `{ term }` entry, before the safety check. */
function normalizeEntry(raw: unknown): GlossaryTerm | undefined {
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

/**
 * Normalizes one raw entry. Returns `undefined` for anything that is neither
 * a non-blank string nor an object with a non-blank string `term`, and for a
 * term that fails `isSafeGlossaryTerm` (checked after trimming). A
 * non-boolean `important` counts as not important.
 */
export function toGlossaryTerm(raw: unknown): GlossaryTerm | undefined {
	const t = normalizeEntry(raw);
	return t && isSafeGlossaryTerm(t.term) ? t : undefined;
}

/**
 * Valid entries of a raw glossary value; invalid elements are dropped, a
 * non-array yields none. Unsafe terms (line break, control character, too
 * long) are dropped too and logged as a count, never with their value.
 */
export function parseGlossaryEntries(raw: unknown): GlossaryTerm[] {
	if (!Array.isArray(raw)) {
		return [];
	}
	const entries: GlossaryTerm[] = [];
	let unsafe = 0;
	for (const element of raw) {
		const t = normalizeEntry(element);
		if (!t) {
			continue;
		}
		if (isSafeGlossaryTerm(t.term)) {
			entries.push(t);
		} else {
			unsafe++;
		}
	}
	if (unsafe > 0) {
		console.warn(`[Verba] Ignored ${unsafe} glossary ${unsafe === 1 ? 'entry' : 'entries'} with a line break, a control character or more than ${MAX_GLOSSARY_TERM_LENGTH} characters`);
	}
	return entries;
}

/**
 * The terms in priority order: deduplicated (a term marked important in any
 * occurrence is important), important terms first, otherwise in the order
 * given.
 */
export function prioritizeGlossary(entries: readonly (string | GlossaryTerm)[]): string[] {
	const important = new Map<string, boolean>();
	for (const e of entries) {
		// Objects are checked too: every list that reaches a prompt passes here.
		const t = toGlossaryTerm(e);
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
		return { terms: [], entries: [], ignored: 0, warning: `${PROJECT_GLOSSARY_FILE}: invalid JSON syntax` };
	}
	if (!Array.isArray(parsed)) {
		return {
			terms: [],
			entries: [],
			ignored: 0,
			warning: `${PROJECT_GLOSSARY_FILE} must be a JSON array of strings or {"term", "important"} objects (e.g. ["term1", {"term": "term2", "important": true}])`,
		};
	}
	const entries = parseGlossaryEntries(parsed);
	return { terms: prioritizeGlossary(entries), entries, ignored: parsed.length - entries.length };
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
