import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { GLOSSARY_IGNORED_DIRS, GLOSSARY_SCAN_LIMITS, GLOSSARY_SOURCE_EXTENSIONS, PROJECT_GLOSSARY_FILE, readRepoFile, type GlossaryScanHost } from '@verba/core';

/**
 * What `isGlossarySourceFile` drops anyway; left out of the search already, or
 * tests and declarations would use up its limit. Flat, since a glob's braces
 * should not be nested.
 */
const EXCLUDE = `{${[
	...[...GLOSSARY_IGNORED_DIRS, '.*'].map(dir => `**/${dir}/**`),
	...['*.test.*', '*.spec.*', '*.d.ts', 'test_*.py', '*_test.py'].map(file => `**/${file}`),
].join(',')}}`;

/**
 * The file to write the project glossary to. A cloned repository may bring
 * `.verba-glossary.json` as a link, and writing through it would create or
 * overwrite a file anywhere: throws unless the link stays in the workspace.
 */
export function glossaryWriteTarget(root: string): string {
	const file = path.join(root, PROJECT_GLOSSARY_FILE);
	if (!fs.lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink()) { return file; }
	let target: string | undefined;
	try {
		target = fs.realpathSync(file);
	} catch {
		// A link to nowhere: writing would create its target.
	}
	const inside = target && path.relative(fs.realpathSync(root), target);
	if (!target || !inside || inside.split(path.sep)[0] === '..' || path.isAbsolute(inside)) {
		throw new Error(`${PROJECT_GLOSSARY_FILE} is a link to a file outside the workspace or to a missing file. Replace it with a regular file.`);
	}
	return target;
}

/** File access of the glossary generator (`@verba/core`) for a workspace folder. */
export function workspaceScanHost(folder: vscode.WorkspaceFolder): GlossaryScanHost {
	const root = folder.uri.fsPath;
	return {
		async listFiles() {
			const found = await vscode.workspace.findFiles(
				new vscode.RelativePattern(folder, `**/*.{${GLOSSARY_SOURCE_EXTENSIONS.join(',')}}`),
				EXCLUDE,
				GLOSSARY_SCAN_LIMITS.maxFiles + 1,
			);
			return {
				files: found.map(uri => path.relative(root, uri.fsPath).split(path.sep).join('/')),
				truncated: found.length > GLOSSARY_SCAN_LIMITS.maxFiles,
			};
		},
		readFile: (relPath, maxBytes) => readRepoFile({
			realpath: fs.promises.realpath,
			open: fs.promises.open,
			sep: path.sep,
			// The last two do not exist on Windows.
			openFlags: fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0),
		}, root, relPath, maxBytes),
	};
}
