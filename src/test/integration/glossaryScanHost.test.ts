import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { isGlossarySourceFile } from '@verba/core';

import { workspaceScanHost } from '../../glossaryScanHost';

suite('workspaceScanHost (VERBA-96)', () => {
	let root: string;
	setup(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'verba-scan-')); });
	teardown(() => { fs.rmSync(root, { recursive: true, force: true }); });

	test('lists only files the scan can use, so tests and declarations do not fill the limit', async () => {
		const wanted = ['src/a.ts', 'src/deep/b.py', 'c.rs', 'D.java'];
		const unwanted = ['src/a.test.ts', 'src/a.spec.ts', 'src/a.d.ts', 'test_b.py', 'b_test.py', 'node_modules/x/i.ts', 'dist/a.ts', '.hidden/a.ts', 'notes.md'];
		for (const file of [...wanted, ...unwanted]) {
			fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
			fs.writeFileSync(path.join(root, file), '');
		}
		const { files, truncated } = await workspaceScanHost({ uri: vscode.Uri.file(root), name: 'x', index: 0 }).listFiles();
		assert.deepStrictEqual([...files].sort(), [...wanted].sort());
		assert.ok(files.every(isGlossarySourceFile));
		assert.strictEqual(truncated, false);
	});
});
