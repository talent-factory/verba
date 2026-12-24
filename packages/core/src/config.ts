import defaultTemplatesData from './config/defaultTemplates.json';

import type { ConfigProvider } from './adapters';
import type { Expansion } from './cleanupService';
import { MAX_ABBREVIATION_LENGTH, MAX_EXPANSION_LENGTH, parseExpansions } from './expansions';
import { parseGlossaryEntries, prioritizeGlossary, type GlossaryEntry, type GlossaryTerm } from './glossary';

/** A post-processing template. Union of both hosts' fields: `icon` (macOS tray + VS Code picker) + `fileTypes` (VS Code auto-select). */
export interface Template {
	name: string;
	prompt: string;
	icon?: string;
	contextAware?: boolean;
	fileTypes?: string[];
	/** Opt-in: force the cleanup output into this ISO 639 language (e.g. "en"),
	 *  regardless of the dictation language. Untrusted (from user config); it is
	 *  narrowed via {@link toLanguageCode} before it can reach a Claude prompt.
	 *  Absent → follow the detected language. */
	outputLanguage?: string;
}

/**
 * A string proven to match the ISO 639 shape (e.g. `"en"`, `"pt-BR"`). Only a
 * value carrying this brand may be interpolated into a Claude language directive,
 * which is what makes the language field safe against prompt injection — the brand
 * is unforgeable except through {@link toLanguageCode}.
 */
export type LanguageCode = string & { readonly __brand: 'LanguageCode' };

/** The single source of truth for the accepted language-code shape. */
const LANGUAGE_CODE_RE = /^[a-z]{2,3}(-[A-Za-z]{2,4})?$/;

/** Type guard: `true` when `v` is a well-formed ISO 639 language code. */
export function isLanguageCode(v: unknown): v is LanguageCode {
	return typeof v === 'string' && LANGUAGE_CODE_RE.test(v);
}

/** Narrows an untrusted value to a {@link LanguageCode}, or `undefined` when it is
 *  absent or malformed. The one gate through which a language code may become a prompt directive. */
export function toLanguageCode(v: unknown): LanguageCode | undefined {
	return isLanguageCode(v) ? v : undefined;
}

/** Narrows a template's raw `outputLanguage`, warning once when a non-empty value is
 *  rejected so a misconfigured code (e.g. `"english"`) is diagnosable rather than silently dropped. */
export function resolveTemplateOutputLanguage(raw: unknown): LanguageCode | undefined {
	const code = toLanguageCode(raw);
	if (raw && !code) {
		console.warn(`[Verba] Ignoring invalid template outputLanguage ${JSON.stringify(raw)}; expected an ISO 639 code like "en".`);
	}
	return code;
}

/** Canonical name of the bundled template selected when dictating into an AI-agent surface.
 *  Shared by both hosts so a rename can't silently desync the two agent-selection paths. */
export const AGENT_INSTRUCTION_TEMPLATE_NAME = 'Agent Instruction';

/** Name of the bundled plain-cleanup template (marks `PipelineContext.plainCleanup`). */
export const PLAIN_CLEANUP_TEMPLATE_NAME = 'Freitext';

/** The surface class the macOS host detects for the app in front when a recording starts. */
export type SurfaceClass = 'generic' | 'editor' | 'agent';

/**
 * Activation model for the macOS host's right-Command / right-Option keys
 * (VERBA-11). `push-to-talk`: hold past `holdThresholdMs` to record, release to
 * stop. `toggle`: a clean press (no other key/modifier/mouse button involved)
 * starts recording, the next one stops it. `both`: a hold is push-to-talk, a
 * short clean tap toggles. The `Control+Alt+D` hotkey toggles in every mode.
 */
export type ActivationMode = 'push-to-talk' | 'toggle' | 'both';

const ACTIVATION_MODES: readonly ActivationMode[] = ['push-to-talk', 'toggle', 'both'];

/**
 * Language of the macOS app's own interface (VERBA-50): tray menu, HUD,
 * notifications and windows. `auto` follows the macOS system language
 * (German if it prefers German, else English). Independent of the dictation
 * and cleanup languages; templates and cleanup output are not affected.
 */
export type UiLanguage = 'auto' | 'de' | 'en';

/** The accepted `uiLanguage` values, in tray-menu order. */
export const UI_LANGUAGES: readonly UiLanguage[] = ['auto', 'de', 'en'];

/** Resolves a raw `uiLanguage` value; anything else (wrong type, unknown code) is `auto`. */
export function resolveUiLanguage(raw: unknown): UiLanguage {
	return typeof raw === 'string' && UI_LANGUAGES.includes(raw.trim() as UiLanguage) ? raw.trim() as UiLanguage : 'auto';
}

export interface ActivationConfig {
	mode: ActivationMode;
	/**
	 * Key held for insert-only dictation. Reserved: resolved/defaulted here, but
	 * NOT yet wired to the macOS event tap — `activation.rs` hardcodes right-Cmd
	 * (keycode 0x36) regardless of this value. Custom key remapping is not yet
	 * supported.
	 */
	insertKey: string;
	/**
	 * Key held for insert-and-submit dictation. Reserved: resolved/defaulted here,
	 * but NOT yet wired to the macOS event tap — `activation.rs` hardcodes
	 * right-Option (keycode 0x3D) regardless of this value. Custom key remapping
	 * is not yet supported.
	 */
	submitKey: string;
	/** Minimum hold (ms) before a press starts push-to-talk recording; a shorter press is ignored (`push-to-talk`) or counts as a toggle tap (`both`). */
	holdThresholdMs: number;
}

/** The activation config default — the single source `resolveActivation` falls back to and hosts may import (e.g. `controller.ts`'s `holdThresholdMs` default). */
export const DEFAULT_ACTIVATION: ActivationConfig = {
	mode: 'push-to-talk',
	insertKey: 'right-command',
	submitKey: 'right-option',
	holdThresholdMs: 200,
};

/** A modifier usable in `shortcuts.openMenu` (left and right keys count the same). */
export type ShortcutModifier = 'control' | 'option' | 'command' | 'shift';

/**
 * The macOS shortcut that opens the tray menu (VERBA-46), resolved from
 * `shortcuts.openMenu`.
 * - `modifiers`: a modifier-only combination (≥ 2 modifiers, e.g. ⌃⌥⌘), seen by
 *   the host's event tap; it fires on a clean release.
 * - `accelerator`: a classic shortcut (Control, or Option and Command together,
 *   plus one key), in the global-shortcut plugin's format (e.g. `"Control+Alt+M"`).
 */
export type MenuShortcut =
	| { kind: 'modifiers'; modifiers: ShortcutModifier[] }
	| { kind: 'accelerator'; accelerator: string };

export interface ShortcutsConfig {
	/** `null` = switched off (`null` or `""` in the config). */
	openMenu: MenuShortcut | null;
	/** The raw `shortcuts.openMenu` value when it was rejected and the default applies, for a host warning. */
	openMenuInvalid?: string;
	/**
	 * Pastes the last dictation again (VERBA-69): a classic shortcut in the
	 * global-shortcut plugin's format (e.g. `"Control+Alt+V"`); `null` = off.
	 */
	pasteLast: string | null;
	/** The raw `shortcuts.pasteLast` value when it was rejected and the default applies, for a host warning. */
	pasteLastInvalid?: string;
}

/** Default `shortcuts.openMenu`: Control + Option + M (a classic shortcut). */
export const DEFAULT_OPEN_MENU_SHORTCUT = 'Ctrl+Alt+M';

/** Default `shortcuts.pasteLast`: Control + Option + V (VERBA-69). */
export const DEFAULT_PASTE_LAST_SHORTCUT = 'Ctrl+Alt+V';

/** The macOS dictation hotkey; `shortcuts.openMenu` must not take it over. */
const DICTATION_HOTKEY_MODIFIERS: readonly ShortcutModifier[] = ['control', 'option'];
const DICTATION_HOTKEY_KEY = 'D';

const MODIFIER_ALIASES: Record<string, ShortcutModifier> = {
	ctrl: 'control', control: 'control', '⌃': 'control',
	alt: 'option', option: 'option', opt: 'option', '⌥': 'option',
	cmd: 'command', command: 'command', super: 'command', meta: 'command', '⌘': 'command',
	shift: 'shift', '⇧': 'shift',
};
/** Canonical order and plugin names for an accelerator. */
const MODIFIER_ORDER: readonly ShortcutModifier[] = ['control', 'option', 'shift', 'command'];
const ACCELERATOR_NAMES: Record<ShortcutModifier, string> = {
	control: 'Control', option: 'Alt', shift: 'Shift', command: 'Command',
};

/** Keys allowed after the modifiers: a letter, a digit, F1–F24 or Space. */
function normalizeShortcutKey(token: string): string | undefined {
	if (/^[a-z0-9]$/i.test(token)) { return token.toUpperCase(); }
	const fn = /^f([1-9]|1[0-9]|2[0-4])$/i.exec(token);
	if (fn) { return `F${fn[1]}`; }
	if (/^space$/i.test(token)) { return 'Space'; }
	return undefined;
}

/**
 * Parses a `shortcuts.openMenu` string (`"Ctrl+Alt+Cmd"`, `"⌃⌥⌘"`,
 * `"Ctrl+Alt+M"`). Tokens are case-insensitive and joined by `+`; a string of
 * modifier symbols only may omit the `+`. `undefined` when the value is
 * malformed, uses fewer than two modifiers without a key, is `Ctrl+Alt` (the
 * modifiers of the dictation hotkey, whose D the event tap may not see), or is
 * a classic shortcut without Control and without Option+Command together
 * (`Cmd+V` would take over every paste, Verba's own included; `Alt+M` types µ)
 * or the dictation hotkey `Ctrl+Alt+D`.
 */
export function parseMenuShortcut(raw: string): MenuShortcut | undefined {
	const text = raw.trim();
	const tokens = /^[⌃⌥⌘⇧]+$/.test(text) ? [...text] : text.split('+').map((t) => t.trim());
	const modifiers = new Set<ShortcutModifier>();
	let key: string | undefined;
	for (const token of tokens) {
		const modifier = MODIFIER_ALIASES[token.toLowerCase()];
		if (modifier) {
			// A modifier after the key, or the same one twice, is a typo.
			if (key !== undefined || modifiers.has(modifier)) { return undefined; }
			modifiers.add(modifier);
			continue;
		}
		const k = normalizeShortcutKey(token);
		if (!k || key !== undefined) { return undefined; }
		key = k;
	}
	const ordered = MODIFIER_ORDER.filter((m) => modifiers.has(m));
	if (key === undefined) {
		// A single modifier would take over every tap of it (e.g. right-⌘ push-to-talk).
		if (ordered.length < 2) { return undefined; }
		if (ordered.length === DICTATION_HOTKEY_MODIFIERS.length && DICTATION_HOTKEY_MODIFIERS.every((m) => modifiers.has(m))) {
			return undefined;
		}
		return { kind: 'modifiers', modifiers: ordered };
	}
	// Command or Option alone are the editing and typing shortcuts of every app.
	if (!modifiers.has('control') && !(modifiers.has('option') && modifiers.has('command'))) { return undefined; }
	if (key === DICTATION_HOTKEY_KEY && ordered.length === DICTATION_HOTKEY_MODIFIERS.length
		&& DICTATION_HOTKEY_MODIFIERS.every((m) => modifiers.has(m))) {
		return undefined;
	}
	return { kind: 'accelerator', accelerator: [...ordered.map((m) => ACCELERATOR_NAMES[m]), key].join('+') };
}

/** The macOS continuous-dictation hotkey (VERBA-65), in the plugin's format: `shortcuts.pasteLast` must not take it. */
const CONTINUOUS_HOTKEY_ACCELERATOR = 'Control+Alt+Shift+D';

/** `null`/`""` switch a shortcut off. */
function isOff(raw: unknown): boolean {
	return raw === null || (typeof raw === 'string' && raw.trim() === '');
}

/**
 * Resolves `shortcuts.pasteLast` (VERBA-69). Only a classic shortcut: a
 * modifier-only combination would need the event tap (`openMenu` owns that
 * path); the menu shortcut's accelerator, its modifier-only combination plus
 * a key, and the continuous-dictation hotkey are taken by Verba itself.
 */
function parsePasteLastShortcut(raw: unknown, openMenu: MenuShortcut | null): string | undefined {
	const parsed = typeof raw === 'string' ? parseMenuShortcut(raw) : undefined;
	if (parsed?.kind !== 'accelerator') { return undefined; }
	if (parsed.accelerator === CONTINUOUS_HOTKEY_ACCELERATOR) { return undefined; }
	if (openMenu?.kind === 'accelerator' && openMenu.accelerator === parsed.accelerator) { return undefined; }
	// A modifier-only menu combination plus a key: the global shortcut may hide
	// the key from the event tap, so the release would also open the menu.
	if (openMenu?.kind === 'modifiers') {
		const names = parsed.accelerator.split('+').slice(0, -1);
		const menuNames = openMenu.modifiers.map((m) => ACCELERATOR_NAMES[m]);
		if (names.length === menuNames.length && menuNames.every((n) => names.includes(n))) { return undefined; }
	}
	return parsed.accelerator;
}

/** Resolves `shortcuts.*`. `null`/`""` switch a shortcut off; anything invalid falls back to the default and is reported in `…Invalid`. */
function resolveShortcuts(provider: ConfigProvider): ShortcutsConfig {
	const rawOpenMenu = provider.get<unknown>('shortcuts.openMenu', DEFAULT_OPEN_MENU_SHORTCUT);
	let openMenu: MenuShortcut | null = null;
	let openMenuInvalid: string | undefined;
	if (!isOff(rawOpenMenu)) {
		const parsed = typeof rawOpenMenu === 'string' ? parseMenuShortcut(rawOpenMenu) : undefined;
		if (parsed) {
			openMenu = parsed;
		} else {
			openMenu = parseMenuShortcut(DEFAULT_OPEN_MENU_SHORTCUT) ?? null;
			openMenuInvalid = JSON.stringify(rawOpenMenu);
		}
	}

	const rawPasteLast = provider.get<unknown>('shortcuts.pasteLast', undefined);
	// The default too may collide with a custom menu shortcut: then it is off.
	const defaultPasteLast = parsePasteLastShortcut(DEFAULT_PASTE_LAST_SHORTCUT, openMenu) ?? null;
	let pasteLast: string | null = null;
	let pasteLastInvalid: string | undefined;
	if (rawPasteLast === undefined) {
		pasteLast = defaultPasteLast;
	} else if (!isOff(rawPasteLast)) {
		const parsed = parsePasteLastShortcut(rawPasteLast, openMenu);
		if (parsed) {
			pasteLast = parsed;
		} else {
			pasteLast = defaultPasteLast;
			pasteLastInvalid = JSON.stringify(rawPasteLast);
		}
	}

	return {
		openMenu,
		...(openMenuInvalid !== undefined ? { openMenuInvalid } : {}),
		pasteLast,
		...(pasteLastInvalid !== undefined ? { pasteLastInvalid } : {}),
	};
}

/**
 * The surface part of the `capture_target` IPC payload — mirrors the Rust `Surface` enum's tagged
 * shape. Internally tagged on `class`: only the `'agent'` variant carries
 * `agent`/`status`/`paneId`, so `{ class: 'agent' }` with no `agent` is no
 * longer constructible.
 */
export type DetectedSurface =
	| { class: 'generic' }
	| { class: 'editor' }
	| {
		class: 'agent';
		agent: string;
		status?: string;
		/** herdr pane id of the focused agent (delivery target); absent unless detected via herdr. */
		paneId?: string;
		/** Resolved repo root of the focused pane, for scope resolution; absent unless detected via herdr. */
		cwd?: string;
	};

/** The 10 bundled default templates — the single canonical source for both hosts. */
export const DEFAULT_TEMPLATES: Template[] = defaultTemplatesData as Template[];

/** Default agent markers matched (case-insensitive) against a focused terminal's window title. */
export const DEFAULT_AGENT_MARKERS = ['claude', 'herdr', 'codex', 'aider', 'cursor'];
/** Default terminal-app bundle identifiers that count as a potential agent surface. */
export const DEFAULT_TERMINAL_APPS = [
	'com.apple.Terminal', 'com.googlecode.iterm2', 'com.mitchellh.ghostty',
	'com.github.wez.wezterm', 'net.kovidgoyal.kitty', 'org.alacritty', 'dev.warp.Warp-Stable',
];
/** Default code-editor bundle identifiers that count as an editor surface. */
export const DEFAULT_EDITOR_APPS = ['com.microsoft.VSCode', 'com.todesktop.230313mzl4w4u92', 'dev.zed.Zed'];

/**
 * Default model of the local cleanup (VERBA-15): the best of the measured ≤4B
 * models, a non-thinking Qwen3 variant (see `packages/core/eval/`).
 */
export const DEFAULT_LOCAL_CLEANUP_MODEL = 'qwen3:4b-instruct';

/** Raw on-disk/settings shape — every field optional and untrusted. */
export interface VerbaConfig {
	language?: string;
	transcription?: { language?: string; provider?: string; localModel?: string };
	/** VERBA-15: `provider` `claude` (default) | `local` (Ollama); `localModel` an Ollama model name. */
	cleanup?: { provider?: string; localModel?: string };
	/** VERBA-70: a plain string or `{ term, important }`; important terms take priority. */
	glossary?: GlossaryEntry[];
	expansions?: Expansion[];
	templates?: unknown[];
	activeTemplate?: string;
	audioDevice?: string;
	agentMarkers?: string[];
	terminalApps?: string[];
	editorApps?: string[];
	activation?: {
		mode?: string;
		insertKey?: string;
		submitKey?: string;
		holdThresholdMs?: number;
	};
	/** macOS only (VERBA-46/69): `openMenu` opens the tray menu, `pasteLast` pastes the last dictation again; `null`/`""` = off. */
	shortcuts?: {
		openMenu?: string | null;
		pasteLast?: string | null;
	};
	/** macOS only (VERBA-50): interface language, `auto` | `de` | `en`. */
	uiLanguage?: string;
}

/** Fully resolved, validated config — total for downstream consumers. */
export interface ResolvedConfig {
	language: string;
	transcriptionLanguage: string;
	provider: string;
	localModel: string;
	/**
	 * `cleanup.provider` as configured (default `claude`); validated by the
	 * host with `cleanupProviderKind`, so a typo is never taken for the cloud.
	 */
	cleanupProvider: string;
	/** `cleanup.localModel`: the Ollama model of the local cleanup (VERBA-15). */
	cleanupLocalModel: string;
	/** Glossary terms in priority order (important first), deduplicated. */
	glossary: string[];
	/**
	 * The valid glossary entries in config order with their `important` flag,
	 * for hosts that merge them with a project glossary (`mergeGlossary`).
	 */
	glossaryEntries: GlossaryTerm[];
	expansions: Expansion[];
	templates: Template[];
	activeTemplate: Template;
	audioDevice?: string;
	agentMarkers: string[];
	terminalApps: string[];
	editorApps: string[];
	activation: ActivationConfig;
	shortcuts: ShortcutsConfig;
	/** macOS interface language (VERBA-50); the VS Code host ignores it. */
	uiLanguage: UiLanguage;
}

function nonEmptyString(v: unknown): v is string {
	return typeof v === 'string' && v.trim().length > 0;
}
/** Keeps only non-empty (trimmed) string entries; drops invalid entries per-element. */
function resolveStringArray(v: unknown): string[] {
	return Array.isArray(v)
		? v.filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
		: [];
}

/** Keeps only usable expansion entries (`toSafeExpansion`, VERBA-94); the log
 *  gives the number of dropped ones, never their content. */
function resolveExpansionArray(v: unknown): Expansion[] {
	const { valid, skipped } = parseExpansions(v);
	if (skipped > 0) {
		console.warn(`[Verba] Ignored ${skipped} ${skipped === 1 ? 'expansion' : 'expansions'}: blank or malformed, with an invalid character, or too long (abbreviation over ${MAX_ABBREVIATION_LENGTH} or expansion over ${MAX_EXPANSION_LENGTH} characters)`);
	}
	return valid;
}
function isTemplateArray(v: unknown): v is Template[] {
	return Array.isArray(v) && v.length > 0 && v.every(
		(x) => !!x && typeof x === 'object'
			&& nonEmptyString((x as Template).name)
			&& typeof (x as Template).prompt === 'string',
	);
}

/**
 * Ensures a resolved template's `outputLanguage` is a validated ISO-639 code or
 * absent — never a raw, unvalidated string. Applied during {@link resolveConfig}
 * so the resolved config is total at the config boundary: a consumer that reads
 * `template.outputLanguage` directly (bypassing the prompt-sink guard) can no
 * longer receive an injection payload. Invalid codes are dropped (and logged once
 * by {@link resolveTemplateOutputLanguage}).
 */
function sanitizeTemplateOutputLanguage(t: Template): Template {
	if (t.outputLanguage === undefined) { return t; }
	return { ...t, outputLanguage: resolveTemplateOutputLanguage(t.outputLanguage) };
}

/** Returns the template named `name`, or the first template when unnamed/unknown. */
export function resolveActiveTemplate(templates: Template[], name?: string): Template {
	const found = name ? templates.find((t) => t.name === name) : undefined;
	return found ?? templates[0];
}

/**
 * Resolves the activation config (push-to-talk / toggle / both, keys, hold
 * threshold). Falls back per-field to {@link DEFAULT_ACTIVATION} — a
 * partial/invalid `activation` block never invalidates the whole block, only
 * the offending field.
 */
function resolveActivation(provider: ConfigProvider): ActivationConfig {
	const rawMode = provider.get<unknown>('activation.mode', DEFAULT_ACTIVATION.mode);
	const rawInsertKey = provider.get<unknown>('activation.insertKey', DEFAULT_ACTIVATION.insertKey);
	const rawSubmitKey = provider.get<unknown>('activation.submitKey', DEFAULT_ACTIVATION.submitKey);
	const rawThreshold = provider.get<unknown>('activation.holdThresholdMs', DEFAULT_ACTIVATION.holdThresholdMs);
	return {
		mode: ACTIVATION_MODES.includes(rawMode as ActivationMode) ? rawMode as ActivationMode : DEFAULT_ACTIVATION.mode,
		insertKey: nonEmptyString(rawInsertKey) ? rawInsertKey.trim() : DEFAULT_ACTIVATION.insertKey,
		submitKey: nonEmptyString(rawSubmitKey) ? rawSubmitKey.trim() : DEFAULT_ACTIVATION.submitKey,
		holdThresholdMs: typeof rawThreshold === 'number' && Number.isFinite(rawThreshold) && rawThreshold >= 0
			? rawThreshold
			: DEFAULT_ACTIVATION.holdThresholdMs,
	};
}

/**
 * Resolves the shared config from a host's raw values. Never throws: every
 * wrong-typed or absent field falls back to its default. Templates are
 * all-or-nothing (one invalid entry → the 10 bundled defaults).
 */
/**
 * `cleanup.provider` / `transcription.provider`: the cloud default only when
 * the key is absent. Any value that is present stays as written (a non-string
 * as its JSON text, a blank string as `""`), so the host refuses it instead of
 * sending the text or audio of a user who meant `local` to the cloud
 * (VERBA-15, VERBA-96).
 */
function resolveProvider(rawSection: unknown, raw: unknown, cloudDefault: string): string {
	// `"cleanup": "local"` (flat form) or `"cleanup": null`: the section is
	// present but no object, so its `provider` reads as absent — it must not
	// become the cloud default either.
	if (rawSection !== undefined && !isPlainObject(rawSection)) { return JSON.stringify(rawSection); }
	if (raw === undefined) { return cloudDefault; }
	return typeof raw === 'string' ? raw.trim() : JSON.stringify(raw);
}

/**
 * `cleanup.localModel`: the default only when absent. A present value that is
 * no usable string stays as its JSON text, so the error names what the user
 * wrote instead of silently running (or asking to pull) another model.
 */
function resolveCleanupLocalModel(raw: unknown): string {
	if (raw === undefined) { return DEFAULT_LOCAL_CLEANUP_MODEL; }
	return nonEmptyString(raw) ? raw.trim() : JSON.stringify(raw);
}

function isPlainObject(v: unknown): boolean {
	return typeof v === 'object' && v !== null && !Array.isArray(v);
}

export function resolveConfig(provider: ConfigProvider): ResolvedConfig {
	const rawLanguage = provider.get<unknown>('language', 'auto');
	const rawTranscriptionLanguage = provider.get<unknown>('transcription.language', 'multi');
	const rawTranscription = provider.get<unknown>('transcription', undefined);
	const rawProvider = provider.get<unknown>('transcription.provider', undefined);
	const rawLocalModel = provider.get<unknown>('transcription.localModel', 'base');
	const rawCleanup = provider.get<unknown>('cleanup', undefined);
	const rawCleanupProvider = provider.get<unknown>('cleanup.provider', undefined);
	const rawCleanupLocalModel = provider.get<unknown>('cleanup.localModel', undefined);
	const rawGlossary = provider.get<unknown>('glossary', []);
	const glossaryEntries = parseGlossaryEntries(rawGlossary);
	const rawExpansions = provider.get<unknown>('expansions', []);
	const rawTemplates = provider.get<unknown>('templates', []);
	const rawActiveTemplate = provider.get<unknown>('activeTemplate', '');
	const rawAudioDevice = provider.get<unknown>('audioDevice', '');
	const agentMarkers = resolveStringArray(provider.get<unknown>('agentMarkers', DEFAULT_AGENT_MARKERS));
	const terminalApps = resolveStringArray(provider.get<unknown>('terminalApps', DEFAULT_TERMINAL_APPS));
	const editorApps = resolveStringArray(provider.get<unknown>('editorApps', DEFAULT_EDITOR_APPS));

	const templates = (isTemplateArray(rawTemplates) ? rawTemplates : DEFAULT_TEMPLATES)
		.map(sanitizeTemplateOutputLanguage);

	return {
		language: nonEmptyString(rawLanguage) ? rawLanguage : 'auto',
		transcriptionLanguage: nonEmptyString(rawTranscriptionLanguage) ? rawTranscriptionLanguage : 'multi',
		provider: resolveProvider(rawTranscription, rawProvider, 'deepgram'),
		localModel: nonEmptyString(rawLocalModel) ? rawLocalModel : 'base',
		cleanupProvider: resolveProvider(rawCleanup, rawCleanupProvider, 'claude'),
		cleanupLocalModel: resolveCleanupLocalModel(rawCleanupLocalModel),
		glossary: prioritizeGlossary(glossaryEntries),
		glossaryEntries,
		expansions: resolveExpansionArray(rawExpansions),
		templates,
		activeTemplate: resolveActiveTemplate(templates, nonEmptyString(rawActiveTemplate) ? rawActiveTemplate : undefined),
		audioDevice: nonEmptyString(rawAudioDevice) ? rawAudioDevice.trim() : undefined,
		agentMarkers: agentMarkers.length ? agentMarkers : DEFAULT_AGENT_MARKERS,
		terminalApps: terminalApps.length ? terminalApps : DEFAULT_TERMINAL_APPS,
		editorApps: editorApps.length ? editorApps : DEFAULT_EDITOR_APPS,
		activation: resolveActivation(provider),
		shortcuts: resolveShortcuts(provider),
		uiLanguage: resolveUiLanguage(provider.get<unknown>('uiLanguage', 'auto')),
	};
}
