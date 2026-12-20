import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { runTests } from '@vscode/test-electron';

async function main() {
	// A fresh profile per run: the default `.vscode-test/user-data` persists
	// state between runs (e.g. a remembered template or restored editors),
	// which would let dictation.start skip the template picker and start a
	// real recording in the integration tests.
	const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'verba-vscode-test-'));
	try {
		const extensionDevelopmentPath = path.resolve(__dirname, '../../');
		const extensionTestsPath = path.resolve(__dirname, './integration/index');

		await runTests({
			extensionDevelopmentPath,
			extensionTestsPath,
			launchArgs: [`--user-data-dir=${userDataDir}`],
		});
	} catch (err) {
		console.error('Failed to run tests:', err);
		process.exitCode = 1;
	} finally {
		fs.rmSync(userDataDir, { recursive: true, force: true });
	}
}

main();
