import { execFile } from 'node:child_process';
import { constants, promises as fs } from 'node:fs';
import * as path from 'node:path';

import { GLOSSARY_SCAN_LIMITS, isGlossarySourceFile, isIgnoredGlossaryDir, readRepoFile, type GlossaryScanHost } from '@verba/core';

/**
 * The repository may be a foreign clone whose `.git/config` names programs.
 * These options override every key that makes `git ls-files` run one or use the
 * network. Mirrors `SAFE_GIT_CONFIG` in the macOS app's `context_hints.rs`
 * (test-checked); see there for the reasons.
 */
export const SAFE_GIT_CONFIG = [
	'--no-optional-locks',
	'-c', 'core.fsmonitor=false',
	'-c', 'core.untrackedCache=false',
	'-c', 'core.hooksPath=/dev/null',
	'-c', 'core.pager=cat',
	'-c', 'diff.external=',
	'-c', 'log.showSignature=false',
	'-c', 'gpg.program=/usr/bin/false',
	'-c', 'gpg.ssh.program=/usr/bin/false',
	'-c', 'gpg.x509.program=/usr/bin/false',
	'-c', 'protocol.allow=never',
	'-c', 'protocol.file.allow=never',
	'-c', 'protocol.ext.allow=never',
	'-c', 'protocol.ssh.allow=never',
	'-c', 'protocol.git.allow=never',
	'-c', 'protocol.http.allow=never',
	'-c', 'protocol.https.allow=never',
	'-c', 'core.sshCommand=/usr/bin/false',
	'-c', 'core.askPass=/usr/bin/false',
	'-c', 'credential.helper=',
	'-c', 'diff.renames=false',
];

const GIT_TIMEOUT_MS = 5000;
const GIT_MAX_OUTPUT = 32 * 1024 * 1024;
/** Directory entries the walk without git looks at. */
const MAX_WALK_ENTRIES = 100_000;

/** The environment for git, without inherited `GIT_*` (they could redirect it to another repository). */
function gitEnv(): NodeJS.ProcessEnv {
	const inherited = Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith('GIT_'));
	return {
		...Object.fromEntries(inherited),
		GIT_CONFIG_NOSYSTEM: '1',
		GIT_TERMINAL_PROMPT: '0',
		GIT_NO_LAZY_FETCH: '1',
		GIT_PROTOCOL_FROM_USER: '0',
		GIT_ASKPASS: '/usr/bin/false',
		SSH_ASKPASS: '/usr/bin/false',
		LC_ALL: 'C', // its messages are matched below
	};
}

/** What git lists below `root`, or why it cannot. */
type GitListing = { files: string[]; incomplete: boolean } | 'no-repository' | 'failed';

/** Tracked and untracked files that are not ignored. */
function gitFiles(root: string): Promise<GitListing> {
	const args = [...SAFE_GIT_CONFIG, '-C', root, 'ls-files', '-z', '--cached', '--others', '--exclude-standard'];
	// Windows looks for `git` in the working directory first, which may be the
	// scanned project: use a directory it does not control.
	const options = { cwd: path.dirname(process.execPath), env: gitEnv(), timeout: GIT_TIMEOUT_MS, maxBuffer: GIT_MAX_OUTPUT };
	return new Promise((resolve) => {
		execFile('git', args, options, (err, stdout, stderr) => {
			if (err) {
				resolve(/not a git repository/i.test(stderr) ? 'no-repository' : 'failed');
			} else {
				resolve({ files: stdout.split('\0').filter(Boolean), incomplete: /could not open directory/i.test(stderr) });
			}
		});
	});
}

/** Source files below `root` without git: bounded, follows no links, skips the ignored directories. */
async function walkFiles(root: string): Promise<{ files: string[]; truncated: boolean; incomplete: boolean }> {
	const files: string[] = [];
	const dirs = [''];
	const deadline = Date.now() + GIT_TIMEOUT_MS;
	let entries = 0;
	let incomplete = false;
	for (let dir = dirs.shift(); dir !== undefined; dir = dirs.shift()) {
		try {
			for await (const entry of await fs.opendir(path.join(root, dir))) {
				if (++entries > MAX_WALK_ENTRIES || files.length > GLOSSARY_SCAN_LIMITS.maxFiles || Date.now() > deadline) {
					return { files, truncated: true, incomplete };
				}
				const relPath = dir ? `${dir}/${entry.name}` : entry.name;
				if (entry.isDirectory() && !isIgnoredGlossaryDir(entry.name)) {
					dirs.push(relPath);
				} else if (entry.isFile() && isGlossarySourceFile(relPath)) {
					files.push(relPath);
				}
			}
		} catch {
			if (dir === '') { throw new Error('projectRoot cannot be listed (no permission?)'); }
			incomplete = true;
		}
	}
	return { files, truncated: false, incomplete };
}

// Neither extra flag exists on Windows. O_NONBLOCK: opening a FIFO must not hang.
const OPEN_FLAGS = constants.O_RDONLY | (constants.O_NONBLOCK ?? 0);
const OPEN_FLAGS_NO_LINK = OPEN_FLAGS | (constants.O_NOFOLLOW ?? 0);

/** Reads a `.verba-glossary.json`: a regular file (or a link to one) of bounded size. */
export async function readGlossaryText(file: string): Promise<string> {
	const handle = await fs.open(file, OPEN_FLAGS);
	try {
		const stat = await handle.stat();
		if (!stat.isFile() || stat.size > GLOSSARY_SCAN_LIMITS.maxFileBytes) {
			throw new Error('not a regular file or too large');
		}
		return await handle.readFile('utf-8');
	} finally {
		await handle.close();
	}
}

/** File access of the glossary generator for a project directory; `warnings` fills up while listing. */
export function repoScanHost(root: string): GlossaryScanHost & { warnings: string[] } {
	const warnings: string[] = [];
	return {
		warnings,
		async listFiles() {
			const git = await gitFiles(root);
			if (git === 'failed') {
				warnings.push('Git could not list the files, so the directory was searched instead: candidates may come from files Git ignores.');
			}
			const listing = typeof git === 'string' ? await walkFiles(root) : { ...git, truncated: false };
			if (listing.incomplete) {
				warnings.push('Some directories could not be read; the candidates come from a part of the project.');
			}
			if (typeof git !== 'string' && git.files.length === 0) {
				warnings.push('Git lists no files in projectRoot; it may be ignored by a repository above it.');
			}
			return { files: listing.files, truncated: listing.truncated };
		},
		readFile: (relPath, maxBytes) => readRepoFile({
			realpath: fs.realpath, open: fs.open, sep: path.sep, openFlags: OPEN_FLAGS_NO_LINK,
		}, root, relPath, maxBytes),
	};
}
