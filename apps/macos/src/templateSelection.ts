import { AGENT_INSTRUCTION_TEMPLATE_NAME, type DetectedSurface, type ResolvedConfig, type Template } from '@verba/core';
import { applySelectionRules, needsSelection, selectionForTarget, type SelectionMeta } from './selectionContext';

/**
 * Automatic template choice by target (VERBA-88): the app and, in an editor,
 * the type of the open file decide which template cleans a dictation; the
 * template picked in the tray stays the fallback.
 */

/**
 * The dictation's target, from `capture_target` (`detect.rs`, `dictation_target.rs`): the surface plus
 * the frontmost app and the file extensions in an editor's window title, the
 * open file's first. The title itself never leaves Rust. A continuous
 * dictation goes through {@link agentRuleOnly}.
 */
export type DictationTarget = DetectedSurface & { bundleId?: string; pid?: number; fileExts?: string[] };

const EMAIL_TEMPLATE_NAME = 'E-Mail';

/** App (bundle ID) → name of the bundled template for it. */
const APP_TEMPLATES: Readonly<Record<string, string>> = {
	'com.apple.mail': EMAIL_TEMPLATE_NAME,
	'com.microsoft.Outlook': EMAIL_TEMPLATE_NAME,
	'com.readdle.SparkDesktop': EMAIL_TEMPLATE_NAME,
	'com.readdle.SparkDesktop.appstore': EMAIL_TEMPLATE_NAME,
	'ch.protonmail.desktop': EMAIL_TEMPLATE_NAME,
};

/**
 * File extension → VS Code language ID, since a template's `fileTypes` holds
 * language IDs (shared with the VS Code extension). An extension that is
 * missing here still matches a `fileTypes` entry of the same spelling. Follows
 * VS Code's built-in languages, so `h` is C++ there and here.
 */
const LANGUAGE_BY_EXTENSION = new Map<string, string>(Object.entries({
	java: 'java', kt: 'kotlin', kts: 'kotlin', scala: 'scala', groovy: 'groovy', gradle: 'groovy', clj: 'clojure',
	md: 'markdown', markdown: 'markdown', mdx: 'mdx', txt: 'plaintext', tex: 'latex', rst: 'restructuredtext',
	ts: 'typescript', mts: 'typescript', cts: 'typescript', tsx: 'typescriptreact',
	js: 'javascript', mjs: 'javascript', cjs: 'javascript', jsx: 'javascriptreact',
	py: 'python', pyi: 'python', pyw: 'python', rs: 'rust', go: 'go', rb: 'ruby', php: 'php', swift: 'swift', dart: 'dart', lua: 'lua', r: 'r',
	pl: 'perl', pm: 'perl', jl: 'julia', vb: 'vb',
	c: 'c', cpp: 'cpp', cc: 'cpp', cxx: 'cpp', h: 'cpp', hh: 'cpp', hpp: 'cpp', hxx: 'cpp', cs: 'csharp',
	fs: 'fsharp', fsx: 'fsharp', m: 'objective-c', mm: 'objective-cpp',
	sh: 'shellscript', bash: 'shellscript', zsh: 'shellscript', fish: 'shellscript', ksh: 'shellscript',
	ps1: 'powershell', psm1: 'powershell', psd1: 'powershell', bat: 'bat', cmd: 'bat', dockerfile: 'dockerfile',
	html: 'html', htm: 'html', css: 'css', scss: 'scss', less: 'less', vue: 'vue', svelte: 'svelte',
	json: 'json', jsonc: 'jsonc', yaml: 'yaml', yml: 'yaml', toml: 'toml', xml: 'xml', sql: 'sql', ini: 'ini',
	diff: 'diff', patch: 'diff',
}));

function templateForFileType(templates: readonly Template[], type: string): Template | undefined {
	return templates.find((t) => Array.isArray(t.fileTypes)
		&& t.fileTypes.some((ft) => typeof ft === 'string' && ft.trim().replace(/^\./, '').toLowerCase() === type));
}

/**
 * The first extension of a known type decides, even
 * without a matching template, so `Foo.ts — my.java` never becomes JavaDoc.
 */
function templateForFile(templates: readonly Template[], exts: readonly string[]): Template | undefined {
	for (const raw of exts) {
		const ext = raw.toLowerCase();
		const language = LANGUAGE_BY_EXTENSION.get(ext);
		const found = (language && templateForFileType(templates, language)) || templateForFileType(templates, ext);
		if (found || language) { return found; }
	}
	return undefined;
}

/**
 * The template for a target: agent pane → "Agent Instruction"; elsewhere an
 * active template that works on the selection (*Transform Selection*) stays,
 * since the dictation is then an instruction for it (VERBA-89); editor → the
 * template whose `fileTypes` name the open file's type, known app → its
 * template by name; without a match (or with `autoSelectTemplate: false`) the
 * active template. Only templates the user has are ever chosen.
 */
export function selectTemplate(
	config: Pick<ResolvedConfig, 'templates' | 'activeTemplate'> & { autoSelectTemplate: boolean },
	target: DictationTarget,
): Template {
	if (!config.autoSelectTemplate) { return config.activeTemplate; }
	const named = (name: string | undefined): Template | undefined =>
		name === undefined ? undefined : config.templates.find((t) => t.name === name);
	let found: Template | undefined;
	if (target.class === 'agent') {
		found = named(AGENT_INSTRUCTION_TEMPLATE_NAME);
	} else if (needsSelection(config.activeTemplate)) {
		return config.activeTemplate;
	} else if (target.class === 'editor') {
		found = templateForFile(config.templates, target.fileExts ?? []);
	} else if (target.bundleId !== undefined && Object.prototype.hasOwnProperty.call(APP_TEMPLATES, target.bundleId)) {
		found = named(APP_TEMPLATES[target.bundleId]);
	}
	return found ?? config.activeTemplate;
}

/**
 * The template for one cleanup: chosen, reported through `meta` (HUD, history)
 * and checked against the dictation's selection, all before anything is sent.
 * Throws like `applySelectionRules`.
 */
export function templateForCleanup(
	config: Parameters<typeof selectTemplate>[0],
	target: DictationTarget,
	meta: (SelectionMeta & { templateName?: string; onTemplate?: (name: string) => void }) | undefined,
): Template {
	const template = selectTemplate(config, target);
	if (meta) {
		meta.onTemplate?.(template.name);
		meta.templateName = template.name;
		meta.selection = selectionForTarget(meta.selection, target);
		applySelectionRules(template, meta);
	}
	return template;
}

/**
 * `autoSelectTemplate` (macOS only here, like VS Code's
 * `verba.autoSelectTemplate`): absent → on. Anything but `true`/`false`, or an
 * unreadable config file, may be an attempted opt-out: off.
 */
export function resolveAutoSelectTemplate(config: Record<string, unknown>, malformed = false): boolean {
	if (malformed) { return false; }
	const raw = config.autoSelectTemplate;
	if (raw === undefined) { return true; }
	if (typeof raw === 'boolean') { return raw; }
	console.warn('[Verba] `autoSelectTemplate` is not true/false; automatic template choice off');
	return false;
}

/**
 * The target as a continuous dictation's template choice sees it: only the
 * agent rule applies, since a template like E-Mail or JavaDoc would wrap every
 * single utterance.
 */
export function agentRuleOnly(target: DictationTarget): DictationTarget {
	return { ...target, bundleId: undefined, fileExts: undefined };
}
