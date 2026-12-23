import * as path from 'node:path';

import {
	generateGlossaryCandidates, glossaryCapacity, MAX_GLOSSARY_TERM_LENGTH, mergeGlossary, parseGlossaryFile, prioritizeGlossary, PROJECT_GLOSSARY_FILE,
	type GlossaryCapacity, type GlossaryScanHost, type GlossaryTerm,
} from '@verba/core';

import type { ReadText } from './configFile';

/** Term lists in priority order: important terms first (VERBA-70). */
export interface GlossaryResult {
	global: string[];
	project: string[];
	merged: string[];
	/** The project terms with their `important` flag, in file order. */
	projectEntries: GlossaryTerm[];
	/** Why an existing project file could not be used; also in `warnings`. */
	projectFileProblem?: string;
	warnings: string[];
}

/**
 * Global terms (config.json `glossary`) plus the project's
 * `.verba-glossary.json` in `projectRoot`. Never throws for a missing or
 * invalid project file; that becomes a warning.
 */
export async function loadGlossary(globalTerms: readonly GlossaryTerm[], projectRoot: string | undefined, read: ReadText): Promise<GlossaryResult> {
	let projectFileProblem: string | undefined;
	const warnings: string[] = [];
	let project: GlossaryTerm[] = [];
	if (projectRoot !== undefined) {
		if (!path.isAbsolute(projectRoot)) {
			throw new Error('projectRoot must be an absolute path');
		}
		const file = path.join(projectRoot, PROJECT_GLOSSARY_FILE);
		try {
			const parsed = parseGlossaryFile(await read(file));
			project = parsed.entries;
			projectFileProblem = parsed.warning;
			if (parsed.ignored > 0) {
				warnings.push(`${parsed.ignored} entries of ${PROJECT_GLOSSARY_FILE} are ignored: malformed, over ${MAX_GLOSSARY_TERM_LENGTH} characters, or with a line break, control or invisible character.`);
			}
		} catch (err) {
			if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
				projectFileProblem = `could not read ${file}: ${(err as Error)?.message ?? String(err)}`;
			}
		}
	}
	return {
		global: prioritizeGlossary(globalTerms),
		project: prioritizeGlossary(project),
		merged: mergeGlossary(project, globalTerms),
		projectEntries: project,
		projectFileProblem,
		warnings: projectFileProblem ? [projectFileProblem] : warnings,
	};
}

/** Warning for a project glossary over its limit, else none. The file is never shortened here. */
export function capacityWarnings({ existing, sent, limit }: GlossaryCapacity): string[] {
	return existing > limit
		? [`${PROJECT_GLOSSARY_FILE} has ${existing} terms, more than the limit of ${limit}; ${sent} of them are sent to Deepgram, the cleanup sees all. Do not shorten the file on your own: tell the user, who decides which terms to remove or to mark important.`]
		: [];
}

export interface GlossarySuggestion {
	/** New terms, most important first. */
	candidates: string[];
	existing: number;
	limit: number;
	free: number;
	warnings: string[];
}

/** Terms the project glossary in `projectRoot` could gain, and how many of them fit. Writes nothing. */
export async function suggestGlossary(
	globalTerms: readonly GlossaryTerm[],
	projectRoot: string,
	read: ReadText,
	host: GlossaryScanHost & { warnings?: readonly string[] },
): Promise<GlossarySuggestion> {
	const glossary = await loadGlossary(globalTerms, projectRoot, read);
	if (glossary.projectFileProblem) {
		throw new Error(`${glossary.projectFileProblem}. The file exists but cannot be used: do not overwrite it, ask the user to repair it first.`);
	}
	const scan = await generateGlossaryCandidates(host, glossary.merged);
	const capacity = glossaryCapacity(glossary.projectEntries, globalTerms, scan.candidates);
	const warnings = [...glossary.warnings, ...capacityWarnings(capacity), ...(host.warnings ?? [])];
	if (scan.truncated) {
		warnings.push('The repository exceeds a scan limit (files, size or time); the candidates come from a part of it.');
	}
	if (scan.skippedFiles > 0) {
		warnings.push(`${scan.skippedFiles} files were skipped (too large, unreadable, invalid, or links that may not be followed).`);
	}
	return { candidates: scan.candidates, existing: capacity.existing, limit: capacity.limit, free: capacity.free, warnings };
}
