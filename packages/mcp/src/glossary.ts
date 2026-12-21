import * as path from 'node:path';

import { mergeGlossary, parseGlossaryFile, prioritizeGlossary, PROJECT_GLOSSARY_FILE, type GlossaryTerm } from '@verba/core';

import type { ReadText } from './configFile';

/** Term lists in priority order: important terms first (VERBA-70). */
export interface GlossaryResult {
	global: string[];
	project: string[];
	merged: string[];
	warnings: string[];
}

/**
 * Global terms (config.json `glossary`) plus the project's
 * `.verba-glossary.json` in `projectRoot`. Never throws for a missing or
 * invalid project file; that becomes a warning.
 */
export async function loadGlossary(globalTerms: readonly GlossaryTerm[], projectRoot: string | undefined, read: ReadText): Promise<GlossaryResult> {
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
			if (parsed.warning) {
				warnings.push(parsed.warning);
			}
		} catch (err) {
			if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
				warnings.push(`could not read ${file}: ${(err as Error)?.message ?? String(err)}`);
			}
		}
	}
	return {
		global: prioritizeGlossary(globalTerms),
		project: prioritizeGlossary(project),
		merged: mergeGlossary(project, globalTerms),
		warnings,
	};
}
