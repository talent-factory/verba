import { invoke } from '@tauri-apps/api/core';
import {
	resolveConfig,
	resolveActiveTemplate,
	resolveTemplateOutputLanguage,
	DEFAULT_TEMPLATES,
	AGENT_INSTRUCTION_TEMPLATE_NAME,
	type ConfigProvider,
	type DetectedSurface,
	type Expansion,
	type PipelineContext,
	type ResolvedConfig,
	type SurfaceClass,
	type Template,
} from '@verba/core';

import { resolveHistoryConfig, type HistoryConfig } from '../history/historyConfig';

export { resolveActiveTemplate, DEFAULT_TEMPLATES };
export type { ResolvedConfig, Template };

/** The macOS config: core's resolved config plus macOS-only sections. */
export type MacConfig = ResolvedConfig & { history: HistoryConfig };

/** A `ConfigProvider` over a parsed JSON object; resolves dotted keys by walking it. */
export class ObjectConfigProvider implements ConfigProvider {
	constructor(private readonly obj: Record<string, unknown>) {}
	get<T>(key: string, def: T): T {
		let cur: unknown = this.obj;
		for (const part of key.split('.')) {
			if (cur && typeof cur === 'object' && Object.prototype.hasOwnProperty.call(cur, part)) {
				cur = (cur as Record<string, unknown>)[part];
			} else {
				return def;
			}
		}
		return (cur === undefined ? def : (cur as T));
	}
}

/** Reads the raw config file contents; defaults to the Tauri `read_config` command. */
export type ReadConfig = () => Promise<string>;
const invokeReadConfig: ReadConfig = () => invoke<string>('read_config');

/**
 * Reads and resolves the user config via `@verba/core` (plus the macOS-only
 * `history.*` section). Never throws. `onMalformed`
 * fires only when the file content is present but not valid JSON (absent/unreadable
 * → `"{}"`), so callers can surface a syntax error the user can fix.
 */
export async function loadConfig(
	readConfig: ReadConfig = invokeReadConfig,
	onMalformed?: (err: unknown) => void,
): Promise<MacConfig> {
	let obj: Record<string, unknown> = {};
	let malformed = false;
	try {
		const parsed: unknown = JSON.parse(await readConfig());
		if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
			obj = parsed as Record<string, unknown>;
		} else {
			// Valid JSON but no object (array, string, …): as unusable as a syntax error.
			throw new Error('config.json is not a JSON object');
		}
	} catch (err) {
		console.warn('[Verba] Could not read/parse config; using defaults:', err);
		malformed = true;
		onMalformed?.(err);
	}
	const provider = new ObjectConfigProvider(obj);
	const history = resolveHistoryConfig(provider, obj);
	// Defaults stand in for a file we could not read: never prune with them,
	// and never record either (the user may have switched history off).
	if (malformed) {
		history.pruneAllowed = false;
		history.enabled = false;
	}
	return { ...resolveConfig(provider), history };
}

/** The mutable sinks a resolved config is applied to at runtime. */
export interface ApplyTargets {
	setLanguage(language: string): void;
	setGlossary(terms: string[]): void;
	setExpansions(expansions: Expansion[]): void;
}

/** Applies the wired config values to the running provider/cleanup. */
export function applyConfig(config: ResolvedConfig, targets: ApplyTargets): void {
	targets.setLanguage(config.transcriptionLanguage);
	targets.setGlossary(config.glossary);
	targets.setExpansions(config.expansions);
}

/**
 * Builds the pipeline context for a dictation: injects the active template's
 * prompt, and pins the cleanup language when the user chose a fixed one.
 */
/** Picks the template for a detected surface: an agent surface → the "Agent
 *  Instruction" template (if present); otherwise the configured active template. */
export function templateForSurface(config: ResolvedConfig, surfaceClass: SurfaceClass): Template {
	if (surfaceClass === 'agent') {
		const agent = config.templates.find(t => t.name === AGENT_INSTRUCTION_TEMPLATE_NAME);
		if (agent) {
			return agent;
		}
	}
	return config.activeTemplate;
}

/**
 * Resolves scope snippets for an agent surface via the native grepai command.
 * Returns [] — no `## Scope` — when the template is not contextAware, the surface
 * is not an agent with a resolvable repo root, or grepai fails/finds nothing.
 * Graceful degradation: never throws (TF-531 AC6).
 */
export async function agentContextSnippets(
	surface: DetectedSurface,
	template: Template,
	invoke: <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>,
	limit: number,
	query: string,
): Promise<string[]> {
	if (!template.contextAware || surface.class !== 'agent' || !surface.cwd) {
		return [];
	}
	try {
		return await invoke<string[]>('grepai_search', { query, cwd: surface.cwd, limit });
	} catch (err) {
		console.warn('[Verba] grepai scope resolution failed, proceeding without ## Scope:', err);
		return [];
	}
}

export function cleanupContextFor(config: ResolvedConfig, context?: PipelineContext, templateOverride?: Template): PipelineContext {
	const template = templateOverride ?? config.activeTemplate;
	const merged: PipelineContext = { ...context, templatePrompt: template.prompt };
	if (config.language !== 'auto') {
		merged.detectedLanguage = config.language;
	}
	const outputLanguage = resolveTemplateOutputLanguage(template.outputLanguage);
	if (outputLanguage) {
		merged.outputLanguage = outputLanguage;
	}
	return merged;
}
