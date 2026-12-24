import * as path from 'path';
import * as fs from 'fs';
import MochaModule = require('mocha');

// Mocha 12 ships as an ES module. In a Node with require(esm) that does not
// unwrap the default export (Node 22, e.g. the VS Code extension host),
// require('mocha') returns the module namespace and the constructor sits
// under `default`; Node 24 returns the constructor itself.
const Mocha: typeof MochaModule =
	(MochaModule as unknown as { default?: typeof MochaModule }).default ?? MochaModule;

export function run(): Promise<void> {
	const mocha = new Mocha({
		ui: 'tdd',
		color: true,
		timeout: 10000,
	});

	const testsRoot = __dirname;

	return new Promise((resolve, reject) => {
		const testFiles = fs.readdirSync(testsRoot)
			.filter(f => f.endsWith('.test.js'));

		for (const file of testFiles) {
			mocha.addFile(path.resolve(testsRoot, file));
		}

		try {
			mocha.run(failures => {
				if (failures > 0) {
					reject(new Error(`${failures} tests failed.`));
				} else {
					resolve();
				}
			});
		} catch (err) {
			reject(err);
		}
	});
}
