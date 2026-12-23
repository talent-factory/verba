import { invoke } from '@tauri-apps/api/core';
import {
	resolveConfig,
	resolveActiveTemplate,
	cleanupContextFor,
	ObjectConfigProvider,
	parseExpansions,
	DEFAULT_TEMPLATES,
	type DetectedSurface,
	type Expansion,
	type ResolvedConfig,
	type Template,
} from '@verba/core';

import { resolveHistoryConfig, type HistoryConfig } from '../history/historyConfig';
import { resolveContextHintsEnabled } from '../contextHints';
import { resolveLivePreview } from '../visualization/livePreview';
import { resolveAutoSelectTemplate } from '../templateSelection';
import { resolveSelectionContext, resolveSelectionCopyFallback } from '../selectionContext';

// ObjectConfigProvider and cleanupContextFor live in @verba/core (shared with the
// MCP server, VERBA-14); re-exported so existing imports keep working.
export { resolveActiveTemplate, cleanupContextFor, ObjectConfigProvider, DEFAULT_TEMPLATES };
export type { ResolvedConfig, Template };

/**
 * The macOS config: core's resolved config plus macOS-only sections.
 */
export type MacConfig = ResolvedConfig & {
	history: HistoryConfig;
	contextHints: boolean;
	/** `cleanup.selectionContext` (VERBA-89): the text selected at the start goes to the cleanup. */
	selectionContext: boolean;
	/** `cleanup.selectionCopyFallback` (VERBA-98): read it by ⌘C where the app does not report it. */
	selectionCopyFallback: boolean;
	/** `continuous.livePreview` (VERBA-71): interim text of a continuous dictation in the HUD. */
	livePreview: boolean;
	/** `autoSelectTemplate` (VERBA-88): choose the template by target app / file type. */
	autoSelectTemplate: boolean;
};

/** Reads the raw config file contents; defaults to the Tauri `read_config` command. */
export type ReadConfig = () => Promise<string>;
const invokeReadConfig: ReadConfig = () => invoke<string>('read_config');

/**
 * Reads and resolves the user config via `@verba/core` (plus the macOS-only
 * `history.*` and `continuous.*` sections). Never throws. `onMalformed`
 * fires only when the file content is present but not valid JSON (absent/unreadable
 * → `"{}"`), so callers can surface a syntax error the user can fix.
 */
export async function loadConfig(
	readConfig: ReadConfig = invokeReadConfig,
	onMalformed?: (err: unknown) => void,
	previous?: Pick<MacConfig, 'provider' | 'localModel'> & Partial<Pick<MacConfig, 'cleanupProvider' | 'cleanupLocalModel'>>,
	onSkippedExpansions?: (count: number) => void,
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
	const resolved = resolveConfig(provider);
	// Always reported, also 0, so the caller can tell when the number changed (VERBA-94).
	onSkippedExpansions?.(parseExpansions(provider.get<unknown>('expansions', undefined)).skipped);
	// VERBA-17: the default provider is the cloud. Standing in for a file we
	// could not read, it would send the audio of a user who chose `local` to
	// Deepgram. Keep the last good choice instead; without one, no provider
	// (the dictation fails with a message).
	if (malformed) {
		resolved.provider = previous?.provider ?? PROVIDER_UNKNOWN;
		resolved.localModel = previous?.localModel ?? resolved.localModel;
		// VERBA-15: the same for the cleanup — the default `claude` would send the
		// text of a user who chose `local` to Anthropic. An unknown value makes the
		// cleanup switch skip the cleanup (raw transcript, with a message).
		resolved.cleanupProvider = previous?.cleanupProvider ?? PROVIDER_UNKNOWN;
		resolved.cleanupLocalModel = previous?.cleanupLocalModel ?? resolved.cleanupLocalModel;
	}
	// VERBA-68/73: screen content goes to Deepgram only when the file opts in
	// (`transcription.contextHints: true`); never from a file we could not read.
	const contextHints = !malformed && resolveContextHintsEnabled(obj);
	return {
		...resolved, history, contextHints,
		selectionContext: !malformed && resolveSelectionContext(obj),
		selectionCopyFallback: !malformed && resolveSelectionCopyFallback(obj),
		livePreview: resolveLivePreview(provider, obj, malformed),
		autoSelectTemplate: resolveAutoSelectTemplate(obj, malformed),
	};
}

/** `provider` / `cleanupProvider` while config.json is unreadable and no earlier choice is known (VERBA-17, VERBA-15). */
export const PROVIDER_UNKNOWN = '';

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
