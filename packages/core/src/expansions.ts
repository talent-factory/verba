/**
 * Text expansions (abbreviation → long form) as they may enter the cleanup
 * prompt (VERBA-94). In VS Code they also come from a `.verba-expansions.json`
 * in the workspace, i.e. possibly from a foreign repository.
 */

import type { Expansion } from './cleanupService';
import { hasUnsafePromptChars } from './glossary';

/** Longest abbreviation accepted, in UTF-16 code units after normalizing. */
export const MAX_ABBREVIATION_LENGTH = 64;

/**
 * Longest long form accepted, in UTF-16 code units after normalizing. Far above
 * the glossary's limit: closing formulas, whole sentences and signatures are
 * normal here.
 */
export const MAX_EXPANSION_LENGTH = 500;

/** Result of reading a raw expansions list. */
export interface ParsedExpansions {
	valid: Expansion[];
	/** Entries dropped as malformed, too long or with invalid characters. */
	skipped: number;
}

/** Folds line breaks and tabs to one space: multi-line long forms (signatures) stay usable. */
function normalize(s: string): string {
	return s.replace(/[\r\n\t]+/g, ' ').trim();
}

/** Like the glossary's rule, but a single emoji variation selector right after
 *  an emoji ("❤️") is fine: long forms are prose. */
function hasUnsafeChars(s: string): boolean {
	return hasUnsafePromptChars(s.replace(/(\p{Emoji})\uFE0F/gu, '$1'));
}

/**
 * Normalizes one raw entry, or `undefined` when it is malformed, blank, too
 * long or contains a control or invisible character (see
 * `hasUnsafePromptChars`). Returns a new object with only the two known fields,
 * so an extra property of a file never reaches the prompt.
 */
export function toSafeExpansion(raw: unknown): Expansion | undefined {
	if (typeof raw !== 'object' || raw === null) {
		return undefined;
	}
	const { abbreviation: rawAbbreviation, expansion: rawExpansion } = raw as { abbreviation?: unknown; expansion?: unknown };
	if (typeof rawAbbreviation !== 'string' || typeof rawExpansion !== 'string') {
		return undefined;
	}
	const abbreviation = normalize(rawAbbreviation);
	const expansion = normalize(rawExpansion);
	if (!abbreviation || abbreviation.length > MAX_ABBREVIATION_LENGTH || hasUnsafeChars(abbreviation)
		|| !expansion || expansion.length > MAX_EXPANSION_LENGTH || hasUnsafeChars(expansion)) {
		return undefined;
	}
	return { abbreviation, expansion };
}

/** The usable entries of a raw list, plus the number of dropped ones (for a log
 *  or warning, which must not name their content). A non-array yields none. */
export function parseExpansions(raw: unknown): ParsedExpansions {
	if (!Array.isArray(raw)) {
		return { valid: [], skipped: 0 };
	}
	const valid = raw.map(toSafeExpansion).filter((e): e is Expansion => e !== undefined);
	return { valid, skipped: raw.length - valid.length };
}
