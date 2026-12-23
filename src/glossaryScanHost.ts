import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { GLOSSARY_IGNORED_DIRS, GLOSSARY_SCAN_LIMITS, GLOSSARY_SOURCE_EXTENSIONS, readRepoFile, type GlossaryScanHost } from '@verba/core';

/**
 * What `isGlossarySourceFile` drops anyway; left out of the search already, or
 * tests and declarations would use up its limit. Flat, since a glob's braces
 * should not be nested.
 */
const EXCLUDE = `{${[
	...[...GLOSSARY_IGNORED_DIRS, '.*'].map(dir => `**/${dir}/**`),
	...['*.test.*', '*.spec.*', '*.d.ts', 'test_*.py', '*_test.py'].map(file => `**/${file}`),
].join(',')}}`;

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
