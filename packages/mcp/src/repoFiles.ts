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
	};
}

/** Tracked and untracked files that are not ignored; `undefined` if git cannot tell (no repository, no git, timeout). */
function gitFiles(root: string): Promise<string[] | undefined> {
	const args = [...SAFE_GIT_CONFIG, '-C', root, 'ls-files', '-z', '--cached', '--others', '--exclude-standard'];
	return new Promise((resolve) => {
		execFile('git', args, { env: gitEnv(), timeout: GIT_TIMEOUT_MS, maxBuffer: GIT_MAX_OUTPUT }, (err, stdout) => {
			resolve(err ? undefined : stdout.split('\0').filter(Boolean));
		});
	});
}

/** Source files below `root` without git: bounded, follows no links, skips the ignored directories. */
async function walkFiles(root: string): Promise<{ files: string[]; truncated: boolean }> {
	const files: string[] = [];
	const dirs = [''];
	const deadline = Date.now() + GIT_TIMEOUT_MS;
	let entries = 0;
	for (let dir = dirs.shift(); dir !== undefined; dir = dirs.shift()) {
		let handle;
		try {
			handle = await fs.opendir(path.join(root, dir));
		} catch {
			continue; // no permission, or removed meanwhile
		}
		for await (const entry of handle) {
			if (++entries > MAX_WALK_ENTRIES || files.length > GLOSSARY_SCAN_LIMITS.maxFiles || Date.now() > deadline) {
				return { files, truncated: true };
			}
			const relPath = dir ? `${dir}/${entry.name}` : entry.name;
			if (entry.isDirectory() && !isIgnoredGlossaryDir(entry.name)) {
				dirs.push(relPath);
			} else if (entry.isFile() && isGlossarySourceFile(relPath)) {
				files.push(relPath);
			}
		}
	}
	return { files, truncated: false };
}

/** File access of the glossary generator for a project directory. */
export function repoScanHost(root: string): GlossaryScanHost {
	return {
		async listFiles() {
			const files = await gitFiles(root);
			return files ? { files, truncated: false } : walkFiles(root);
		},
		readFile: (relPath, maxBytes) => readRepoFile({
			realpath: fs.realpath,
			open: fs.open,
			sep: path.sep,
			// The last two do not exist on Windows.
			openFlags: constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
		}, root, relPath, maxBytes),
	};
}
