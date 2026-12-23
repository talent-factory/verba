/**
 * Project glossary generator (TF-263, VERBA-96): proposes terms for a
 * `.verba-glossary.json` from a repository's manifests, source files and docs,
 * most important first, and says how many of them may go into the file.
 *
 * Shared by the VS Code extension (`dictation.generateGlossary`) and the MCP
 * server (`verba_suggest_glossary`). No filesystem access here: the host lists
 * and reads files ({@link GlossaryScanHost}). The repository is not trusted:
 * what may be read, how much of it and which terms qualify is decided here, so
 * both hosts follow the same rules.
 */

import { estimateKeytermTokens, fillKeytermBudget } from './deepgramProvider';
import { isSafeGlossaryTerm, mergeGlossary, prioritizeGlossary, type GlossaryTerm } from './glossary';

/** Most terms a generated project glossary may hold (existing ones included). */
export const MAX_GENERATED_GLOSSARY_TERMS = 40;

/** Extensions of the source files scanned for declared names. */
export const GLOSSARY_SOURCE_EXTENSIONS = ['ts', 'java', 'py', 'rs'] as const;

/** Directories never scanned, wherever they occur; hidden ones are skipped as well. */
export const GLOSSARY_IGNORED_DIRS = [
	'node_modules', 'dist', 'out', 'target', 'build', 'vendor', 'coverage', 'venv',
	'__pycache__', 'test', 'tests',
] as const;

/** Bounds of one scan. What exceeds them is left out and reported, never an error. */
export interface GlossaryScanLimits {
	maxFiles: number;
	maxFileBytes: number;
	maxTotalChars: number;
	maxDurationMs: number;
}

export const GLOSSARY_SCAN_LIMITS: GlossaryScanLimits = {
	maxFiles: 5000,
	maxFileBytes: 512 * 1024,
	maxTotalChars: 32 * 1024 * 1024,
	maxDurationMs: 10_000,
};

/** Most candidates one scan returns. */
const MAX_CANDIDATES = 100;
/** Most terms taken from docs and manifests each: every one is searched for in the docs, outside the time limit. */
const MAX_PHRASES = 300;

/** Access to one repository. All paths are relative to its root, with `/`. */
export interface GlossaryScanHost {
	/** Files of the repository; `truncated` when the listing hit a bound. */
	listFiles(): Promise<{ files: string[]; truncated: boolean }>;
	/**
	 * Content of a file, `undefined` if it does not exist. Must reject for
	 * anything that is not a regular file inside the repository, for a file
	 * over `maxBytes` and for one that cannot be read.
	 */
	readFile(relPath: string, maxBytes: number): Promise<string | undefined>;
}

/** The slice of Node's `fs.promises` and `path` used by {@link readRepoFile}. */
export interface RepoFs {
	realpath(path: string): Promise<string>;
	open(path: string, flags: number): Promise<{
		stat(): Promise<{ isFile(): boolean; size: number }>;
		readFile(encoding: 'utf-8'): Promise<string>;
		close(): Promise<void>;
	}>;
	/** Path separator of the platform. */
	sep: string;
	/** Read-only, plus `O_NOFOLLOW` and `O_NONBLOCK` (a FIFO must not block) where they exist. */
	openFlags: number;
}

/**
 * `GlossaryScanHost.readFile` for hosts with a filesystem: reads a file only
 * if it is a regular file whose real path lies inside the repository and does
 * not name a secret, so a link such as `README.md -> .env` or `-> ~/.ssh/…` is
 * refused.
 */
export async function readRepoFile(fs: RepoFs, root: string, relPath: string, maxBytes: number): Promise<string | undefined> {
	let real: string;
	const realRoot = await fs.realpath(root);
	try {
		real = await fs.realpath(realRoot + fs.sep + relPath.split('/').join(fs.sep));
	} catch (err) {
		if ((err as { code?: unknown } | null)?.code === 'ENOENT') { return undefined; }
		throw err;
	}
	const base = realRoot.endsWith(fs.sep) ? realRoot : realRoot + fs.sep;
	if (!real.startsWith(base) || real.slice(base.length).split(fs.sep).some(isSecretFileName)) {
		throw new Error('not a readable file of the repository');
	}
	const file = await fs.open(real, fs.openFlags);
	try {
		const stat = await file.stat();
		if (!stat.isFile() || stat.size > maxBytes) {
			throw new Error('not a regular file or too large');
		}
		return await file.readFile('utf-8');
	} finally {
		await file.close();
	}
}

export interface GlossaryScanResult {
	/** New terms, most important first; none is already in the glossary. */
	candidates: string[];
	/** Files that exist but were refused, unreadable or (manifests) invalid. */
	skippedFiles: number;
	/** Whether a bound ended the scan early. */
	truncated: boolean;
}

/** What a manifest names. */
export interface ManifestTerms {
	project?: string;
	dependencies: string[];
	/** The file cannot be parsed. */
	invalid?: boolean;
}

export const STOPWORDS = new Set([
	'index', 'main', 'tests', 'spec', 'App', 'app',
	'constructor', 'prototype', 'toString', 'valueOf',
	'get', 'set', 'put', 'post', 'delete', 'patch',
	'true', 'false', 'null', 'undefined', 'void',
	'src', 'dist', 'out', 'build', 'lib', 'bin',
	'module', 'exports', 'require', 'import',
	'describe', 'suite', 'test', 'expect', 'assert',
	'setup', 'teardown', 'before', 'after',
	// Common English words (from bold markdown / headings)
	'and', 'are', 'but', 'can', 'for', 'from', 'has', 'have', 'its',
	'may', 'must', 'not', 'should', 'that', 'the', 'this', 'was',
	'which', 'who', 'whose', 'will', 'with', 'when',
	// Generic verbs / participles extracted from docs
	'accepts', 'bound', 'definition', 'gets', 'including', 'named',
	'names', 'previously', 'provides', 'receives', 'referenced',
	'returning', 'returns', 'run', 'sent', 'used',
	// Generic programming identifiers
	'attribute', 'argument', 'function', 'header', 'name',
	'node', 'object', 'value', 'hello', 'login',
	// Generic package names
	'cli', 'client', 'common', 'core', 'sdk', 'server', 'types', 'utils',
	// Packages named like everyday words; capitalized ("Next", "Express") they are names
	'async', 'bytes', 'click', 'colors', 'commander', 'cookie', 'debug', 'events', 'express', 'got',
	'marked', 'methods', 'next', 'once', 'open', 'parser', 'path', 'process', 'range', 'request',
	'requests', 'rich', 'router', 'send', 'session', 'through', 'url',
]);

const SECRET_DOTFILES = new Set(['.envrc', '.netrc', '.pgpass', '.npmrc', '.pypirc', '.git-credentials', '.dockercfg', '.htpasswd']);
const SECRET_EXTENSIONS = new Set(['pem', 'key', 'p8', 'p12', 'pfx', 'jks', 'keystore', 'ppk', 'kdbx', 'gpg', 'asc']);

/**
 * Whether a file name looks like it holds secrets. Same rules as
 * `is_secret_file_name` in the macOS app's `context_hints.rs` (VERBA-73).
 */
export function isSecretFileName(fileName: string): boolean {
	const name = fileName.toLowerCase();
	if (/^\.env[.\-_]/.test(name) || name.endsWith('.env') || SECRET_DOTFILES.has(name)) {
		return true;
	}
	const dot = name.lastIndexOf('.');
	if (dot > 0 && SECRET_EXTENSIONS.has(name.slice(dot + 1))) {
		return true;
	}
	const stem = name.replace(/^\.+/, '').split('.')[0];
	return /^(?:id_rsa|id_dsa|id_ecdsa|id_ed25519|client_secret|service-account|service_account)/.test(stem)
		|| stem === 'credentials' || stem === 'secrets' || stem === 'secret';
}

/** Whether a repo-relative path is a source file the scan may read. */
export function isGlossarySourceFile(relPath: string): boolean {
	const segments = relPath.split('/');
	const name = segments.pop() ?? '';
	const ext = name.slice(name.lastIndexOf('.') + 1);
	return (GLOSSARY_SOURCE_EXTENSIONS as readonly string[]).includes(ext)
		&& !segments.some(isIgnoredGlossaryDir)
		&& !/\.(?:test|spec)\.|\.d\.ts$|^test_.*\.py$|_test\.py$/.test(name)
		&& !isSecretFileName(name);
}

/** Whether a directory name is skipped (see {@link GLOSSARY_IGNORED_DIRS}); also `..` and an empty name. */
export function isIgnoredGlossaryDir(name: string): boolean {
	return name === '' || name.startsWith('.') || (GLOSSARY_IGNORED_DIRS as readonly string[]).includes(name);
}

/** Usable new terms in the order given: trimmed, safe, no stopwords, not in `existingTerms`, no duplicates. */
export function filterTerms(raw: readonly string[], existingTerms: readonly string[]): string[] {
	const seen = new Set(existingTerms);
	const result: string[] = [];
	for (const term of raw) {
		const trimmed = term.trim();
		// A candidate the glossary would ignore is not offered at all (VERBA-85).
		if (trimmed.length < 3 || !isSafeGlossaryTerm(trimmed) || STOPWORDS.has(trimmed) || seen.has(trimmed)) {
			continue;
		}
		seen.add(trimmed);
		result.push(trimmed);
	}
	return result;
}

// The patterns below run on untrusted files, and a time limit cannot interrupt
// a regular expression: none may start with an unanchored or multi-line `\s*`,
// which takes quadratic time on a long run of whitespace.

export function parsePackageJson(content: string): ManifestTerms {
	let pkg: unknown;
	try {
		pkg = JSON.parse(content);
	} catch {
		return { dependencies: [], invalid: true };
	}
	const { name, dependencies, devDependencies } = (pkg ?? {}) as Record<string, unknown>;
	const terms: string[] = [];
	const keys = (value: unknown): string[] => typeof value === 'object' && value !== null ? Object.keys(value) : [];
	for (const dep of new Set([...keys(dependencies), ...keys(devDependencies)])) {
		// `@deepgram/sdk` is spoken as "Deepgram" or "SDK", never with its scope.
		const [, scope, name] = /^@([^/]+)\/(.+)$/.exec(dep) ?? [undefined, undefined, dep];
		if (scope && scope !== 'types') { terms.push(scope); }
		terms.push(name);
	}
	return {
		project: typeof name === 'string' ? name.slice(name.indexOf('/') + 1) : undefined,
		dependencies: terms,
	};
}

export function parsePomXml(content: string): ManifestTerms {
	// The first artifactId outside <parent>, which may stand before or after it.
	const parentStart = content.indexOf('<parent>');
	const parentEnd = parentStart < 0 ? -1 : content.indexOf('</parent>', parentStart);
	const withoutParent = parentEnd < 0 ? content : content.slice(0, parentStart) + content.slice(parentEnd);
	const own = /<artifactId>([^<]+)<\/artifactId>/.exec(withoutParent)?.[1].trim();
	const ids = [...content.matchAll(/<(?:artifactId|groupId)>([^<]+)<\/(?:artifactId|groupId)>/g)].map(m => m[1].trim());
	return { project: own, dependencies: ids.filter(id => id !== own) };
}

export function parsePyprojectToml(content: string): ManifestTerms {
	// Other tables have a `name` too (`[[tool.uv.index]]`).
	const names: Record<string, string | undefined> = {};
	let section = '';
	for (const line of content.split('\n')) {
		const header = /^\[\[?([\w][^\]]*)\]/.exec(line);
		if (header) { section = header[1].trim(); }
		const name = /^name[ \t]*=[ \t]*["']([^"']+)["']/.exec(line)?.[1];
		if (name) { names[section] ??= name; }
	}
	const project = names['project'] ?? names['tool.poetry'];
	const deps = [...content.matchAll(/^[ \t]*"([a-zA-Z0-9_-]+)(?:[>=<~!].*)?"/gm)].map(m => m[1]);
	return { project, dependencies: deps.filter(d => d !== project) };
}

export function parseCargoToml(content: string): ManifestTerms {
	const dependencies: string[] = [];
	let project: string | undefined;
	let section = '';
	for (const line of content.split('\n')) {
		const header = /^\[([^\]]+)\]/.exec(line);
		if (header) {
			section = header[1];
			// `[dependencies.tokio]`: a dependency with a table of its own.
			const own = /(?:^|[.-])dependencies\.([\w-]+)$/.exec(section);
			if (own) { dependencies.push(own[1]); }
			continue;
		}
		const entry = /^([\w-]+)[ \t]*[=.](.*)/.exec(line);
		if (!entry) { continue; }
		if (section === 'package' && entry[1] === 'name') {
			project = /"([^"]+)"/.exec(entry[2])?.[1];
		} else if (section.endsWith('dependencies')) {
			dependencies.push(entry[1]);
		}
	}
	return { project, dependencies };
}

const DECLARATIONS: Record<string, RegExp> = {
	ts: /\b(?:class|interface|enum|type|function)\s+(\w+)/g,
	java: /\b(?:class|interface|enum)\s+(\w+)/g,
	py: /^(?:class|def)\s+(\w+)/gm,
	rs: /\b(?:struct|enum|union|trait|type|fn|macro_rules!)\s+(\w+)/g,
};

/** Names declared in a source file; `language` is its extension. */
export function parseSymbols(content: string, language: string): string[] {
	const regex = DECLARATIONS[language];
	if (!regex) { return []; }
	const names = [...withoutInlineTests(content, language).matchAll(regex)].map(m => m[1]);
	return language === 'py' ? names.filter(n => !n.startsWith('_')) : names;
}

/** Rust keeps unit tests at the end of the file; their long names are no vocabulary. */
function withoutInlineTests(content: string, language: string): string {
	if (language !== 'rs') { return content; }
	const tests = /#\[cfg\(test\)\]\s*(?:pub\s+)?mod\s+\w+\s*\{/.exec(content);
	return tests ? content.slice(0, tests.index) : content;
}

/** Headings (h1–h3) and bold spans of a Markdown text, code blocks left out. */
export function parseDocs(content: string): string[] {
	const text = withoutCodeBlocks(content);
	const spans = [
		...text.matchAll(/^#{1,3}[ \t]+(.+)$/gm),
		...text.matchAll(/\*\*([^*\n]+)\*\*/g),
	];
	return spans.map(m => m[1]
		.replace(/\[([^[\]]*)\]\([^()]*\)/g, '$1')
		.replace(/[`*]/g, '')
		.trim()
		.replace(/:$/, ''));
}

function withoutCodeBlocks(markdown: string): string {
	let open: string | undefined;
	return markdown.split('\n').filter((line) => {
		// The rest is cut off, not matched: `.` stops at \r, which would miss the
		// fence in a file with Windows line endings and backtrack on a long one.
		const match = /^ {0,8}(`{3,}|~{3,})/.exec(line);
		const fence = match?.[1];
		const rest = line.slice(match?.[0].length ?? 0);
		if (open !== undefined) {
			// Only a bare fence of the same kind, at least as long, ends the block.
			if (fence?.startsWith(open) && rest.trim() === '') { open = undefined; }
			return false;
		}
		// "```npm i acme```" on one line is a code span.
		if (fence === undefined || (fence[0] === '`' && rest.includes('`'))) { return true; }
		open = fence;
		return false;
	}).join('\n');
}

/** Running text only: no code, link targets or ticket numbers, so neither `verba` nor VERBA-96 is a spelling of "Verba". */
function prose(markdown: string): string {
	return withoutCodeBlocks(markdown)
		.replace(/`[^`\n]*`/g, ' ')
		.replace(/\]\([^()\n]*\)/g, ' ')
		.replace(/https?:\/\/\S+/g, ' ')
		.replace(/\b[A-Z][A-Z0-9]*-\d+/g, ' ');
}

/** Text in which a phrase counts as used: without headings and link texts, which a table of contents repeats. */
function runningText(markdown: string): string {
	return withoutCodeBlocks(markdown)
		.replace(/^#{1,6}[ \t].*$/gm, ' ')
		.replace(/\[[^[\]\n]*\]\([^()\n]*\)/g, ' ');
}

/** Whether a relevant part of the docs is German; mixed ones (an English README) count as well. */
function isGerman(proseWords: Map<string, number>): boolean {
	const count = (words: string[]) => words.reduce((sum, word) => sum + (proseWords.get(word) ?? 0), 0);
	return count(['und', 'der', 'das', 'ist', 'nicht', 'für', 'mit', 'ein']) * 4 > count(['and', 'the', 'is', 'not', 'for', 'with', 'of', 'to']);
}

function countWords(text: string): Map<string, number> {
	const counts = new Map<string, number>();
	for (const [word] of text.matchAll(/[\p{L}\p{N}_]+/gu)) {
		counts.set(word, (counts.get(word) ?? 0) + 1);
	}
	return counts;
}

/** Occurrences of a term that is more than one word (`whisper.cpp`, `Nova 3`). */
function countPhrase(text: string, phrase: string): number {
	let count = 0;
	for (let at = text.indexOf(phrase); at >= 0; at = text.indexOf(phrase, at + phrase.length)) {
		count++;
	}
	return count;
}

const isPlainWord = (term: string): boolean => /^\p{L}\p{Ll}+$/u.test(term);

/** A heading or bold span that reads like a name, not like a sentence or a chapter title. */
function isNameLike(phrase: string): boolean {
	return /^[\p{L}\p{N}][\p{L}\p{N} ._+#&'-]*$/u.test(phrase)
		&& phrase.split(/\s+/).length <= 3
		&& !/\.(?:md|ya?ml|json|toml|txt|sh)$/.test(phrase);
}

/** Everything the ranking looks at. */
interface Evidence {
	/** Number of source files a declared name occurs in. */
	sourceFiles: Map<string, number>;
	/** Names in headings and bold spans. */
	phrases: string[];
	dependencies: string[];
	project?: string;
	/** README.md and CLAUDE.md, complete and as running text. */
	docs: string;
	docsProse: string;
	/** Whether a word occurs in any source file, comments included. */
	inSources(word: string): boolean;
}

/**
 * Orders the terms by how likely they are to be dictated and misheard: the
 * project name, then names used in many source files and named in the docs.
 * What looks like an ordinary word or a chapter title is left out: a short
 * list of names beats a full one.
 */
function rank(evidence: Evidence): string[] {
	const words = countWords(evidence.docs);
	const proseWords = countWords(evidence.docsProse);
	const spellings = preferredSpellings(proseWords);
	const running = runningText(evidence.docs);
	const german = isGerman(proseWords);
	const dependencies = new Set(evidence.dependencies.map(d => spellings.get(d.toLowerCase()) ?? d));
	const phrases = new Set([...evidence.phrases, ...dependencies]);

	const scoreOf = (term: string): number => {
		const mentions = words.get(term) ?? (phrases.has(term) ? countPhrase(term.includes(' ') ? running : evidence.docs, term) : 0);
		let score = 2 * Math.log2(1 + (evidence.sourceFiles.get(term) ?? 0));
		score += mentions > 0 ? 2 + Math.log2(mentions) : 0;
		if (dependencies.has(term)) {
			// Product names the docs talk about are what people say.
			score += mentions > 0 ? 4 : 0;
			// "kysely" or an everyday word? In doubt after all other names.
			if (/^[a-z]+$/.test(term)) { score = Math.min(score, 0); }
		} else if (isPlainWord(term)) {
			// "Deepgram" is a name, "Overview" and "function" are not: a name
			// is capitalized wherever running text uses it. German capitalizes
			// every noun, so there the sources must use the word as well.
			const lower = term.toLowerCase();
			const isName = term !== lower && !proseWords.has(lower) && (proseWords.get(term) ?? 0) >= 3
				&& (!german || evidence.inSources(term));
			score -= isName ? 0 : 8;
		} else if (term.includes(' ')) {
			score -= 3;
		}
		// Long names use up the keyterm budget and are rarely spoken.
		return score - Math.max(0, term.length - 20) / 4;
	};

	const project = evidence.project && (spellings.get(evidence.project.toLowerCase()) ?? evidence.project);
	const scored = [...new Set([...phrases, ...evidence.sourceFiles.keys()])]
		.map(term => ({ term, score: scoreOf(term) }))
		.filter(({ score }) => score >= 0)
		.sort((a, b) => b.score - a.score || (a.term < b.term ? -1 : 1));
	return project ? [project, ...scored.map(s => s.term)] : scored.map(s => s.term);
}

/** How the docs write a word most often, by its lower case (`verba` in package.json, "Verba" in the README). */
function preferredSpellings(proseWords: Map<string, number>): Map<string, string> {
	const spellings = new Map<string, string>();
	for (const [word, count] of proseWords) {
		const key = word.toLowerCase();
		const best = spellings.get(key);
		if (best === undefined || count > proseWords.get(best)!) { spellings.set(key, word); }
	}
	return spellings;
}

const MANIFESTS: [string, (content: string) => ManifestTerms][] = [
	['package.json', parsePackageJson],
	['pom.xml', parsePomXml],
	['pyproject.toml', parsePyprojectToml],
	['Cargo.toml', parseCargoToml],
];
const DOC_FILES = ['README.md', 'CLAUDE.md'];

/**
 * Scans a repository for glossary terms that are not in `existingTerms` yet
 * (compared without case, like the candidates among each other).
 */
export async function generateGlossaryCandidates(
	host: GlossaryScanHost,
	existingTerms: readonly string[],
	limits: GlossaryScanLimits = GLOSSARY_SCAN_LIMITS,
	now: () => number = Date.now,
): Promise<GlossaryScanResult> {
	let skippedFiles = 0;
	const read = async (file: string): Promise<string | undefined> => {
		try {
			return await host.readFile(file, limits.maxFileBytes);
		} catch {
			skippedFiles++;
			return undefined;
		}
	};

	let project: string | undefined;
	let dependencies: string[] = [];
	for (const [file, parse] of MANIFESTS) {
		const content = await read(file);
		if (content === undefined) { continue; }
		const terms = parse(content);
		if (terms.invalid) { skippedFiles++; }
		const name = terms.project?.trim();
		if (name && isNameLike(name)) { project ??= name; }
		dependencies = dependencies.concat(terms.dependencies);
	}
	const docFiles: string[] = [];
	for (const file of DOC_FILES) {
		docFiles.push(await read(file) ?? '');
	}
	const docs = docFiles.join('\n');
	const names = (terms: string[]): string[] => terms.filter(isNameLike).slice(0, MAX_PHRASES);

	const listing = await host.listFiles();
	const files = [...new Set(listing.files)].filter(isGlossarySourceFile).sort();
	let truncated = listing.truncated || files.length > limits.maxFiles;
	// Listing has its own bounds in the host; a slow one must not use up the time for reading.
	const deadline = now() + limits.maxDurationMs;
	const declared = new Set<string>();
	/** Number of files each word occurs in, counted while reading: a scan cut short still ranks by use. */
	const filesWithWord = new Map<string, number>();
	let readFiles = 0;
	let chars = 0;
	for (const file of files.slice(0, limits.maxFiles)) {
		if (now() > deadline || chars > limits.maxTotalChars) {
			truncated = true;
			break;
		}
		const content = await read(file);
		if (content === undefined) { continue; }
		chars += content.length;
		const language = file.slice(file.lastIndexOf('.') + 1);
		const source = withoutInlineTests(content, language);
		readFiles++;
		for (const name of filterTerms(parseSymbols(source, language), existingTerms)) {
			// All lower case is an ordinary word (`fn open`), often from a comment ("type into").
			if (!/^[a-z]+$/.test(name)) { declared.add(name); }
		}
		for (const word of new Set(source.match(/\w+/g))) {
			filesWithWord.set(word, (filesWithWord.get(word) ?? 0) + 1);
		}
	}
	const sourceFiles = new Map([...declared].map(name => [name, filesWithWord.get(name) ?? 0]));

	const ranked = rank({
		sourceFiles,
		phrases: names(docFiles.flatMap(parseDocs)),
		dependencies: names(dependencies),
		project,
		docs,
		docsProse: docFiles.map(prose).join('\n'),
		inSources: word => filesWithWord.has(word),
	});
	const known = new Set(existingTerms.map(t => t.toLowerCase()));
	const candidates = filterTerms(ranked, existingTerms).filter((term) => {
		const key = term.toLowerCase();
		return !known.has(key) && !!known.add(key);
	});
	if (skippedFiles > 0 || truncated) {
		console.warn(`[Verba] Glossary scan: ${readFiles} of ${files.length} source files read, ${skippedFiles} files skipped${truncated ? ', stopped at a scan limit' : ''}`);
	}
	return { candidates: candidates.slice(0, MAX_CANDIDATES), skippedFiles, truncated };
}

/** Stand-ins of 16 characters for terms not known yet; 40 of them just fill the budget. */
const TYPICAL_TERMS = Array.from({ length: MAX_GENERATED_GLOSSARY_TERMS }, (_, i) => `placeholderNam${i + 10}`);

/** How a project glossary relates to what Deepgram gets. */
export interface GlossaryCapacity {
	/** Distinct terms in the project glossary. */
	existing: number;
	/** How many of them are sent to Deepgram, after the global terms. */
	sent: number;
	/** Most terms the project glossary should hold, {@link MAX_GENERATED_GLOSSARY_TERMS} or fewer. */
	limit: number;
	/** How many terms may still be added. */
	free: number;
}

/**
 * The limit of a project glossary: 40 terms, or fewer if the keyterm budget
 * left by the global terms ends earlier. Calculated for `multi`, where a term
 * costs most (VERBA-83), so the result holds for every transcription language.
 *
 * `candidates` are assumed to be appended unmarked and in order; places beyond
 * them are counted for names of typical length. Another selection can cost
 * more; check it by passing it as `project`.
 */
export function glossaryCapacity(
	project: readonly GlossaryTerm[],
	global: readonly GlossaryTerm[],
	candidates: readonly string[] = [],
): GlossaryCapacity {
	const existing = prioritizeGlossary(project);
	const added = [...candidates, ...TYPICAL_TERMS].slice(0, Math.max(0, MAX_GENERATED_GLOSSARY_TERMS - existing.length));
	// Same rule as `truncateKeyterms`, without its log line: these terms are not sent now.
	const { keyterms } = fillKeytermBudget(mergeGlossary([...project, ...added], global), t => estimateKeytermTokens(t, 'multi'));
	const fits = new Set(keyterms);
	const sent = existing.filter(t => fits.has(t)).length;
	const limit = Math.min(MAX_GENERATED_GLOSSARY_TERMS, sent + added.filter(t => fits.has(t)).length);
	return { existing: existing.length, sent, limit, free: Math.max(0, limit - existing.length) };
}
