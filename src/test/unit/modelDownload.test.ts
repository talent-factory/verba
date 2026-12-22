import * as assert from 'assert';
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import type { AddressInfo } from 'net';

import { downloadModelFile } from '../../modelDownload';

const URL_START = 'https://huggingface.co/model.bin';
const MODEL = Buffer.alloc(1_500_000, 7);

suite('downloadModelFile', () => {
	let dir: string;
	let dest: string;
	let server: http.Server;
	let handler: http.RequestListener;
	let requested: string[];

	/** Sends the production code's HTTPS request to the local test server. */
	const get = ((url: string, options: http.RequestOptions, callback: (res: http.IncomingMessage) => void) => {
		requested.push(url);
		const { port } = server.address() as AddressInfo;
		return http.get({ ...options, host: '127.0.0.1', port, path: new URL(url).pathname, agent: false }, callback);
	}) as any;

	const download = (extra: object = {}) =>
		downloadModelFile(URL_START, dest, { signal: new AbortController().signal, get, ...extra });

	setup(async () => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), 'verba-download-'));
		dest = path.join(dir, 'ggml-base.bin');
		requested = [];
		server = http.createServer((req, res) => handler(req, res));
		await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
	});

	teardown(async () => {
		server.closeAllConnections();
		await new Promise(resolve => server.close(resolve));
		fs.rmSync(dir, { recursive: true, force: true });
	});

	/** After a failure an existing model is untouched and no partial file is left. */
	async function assertFailsCleanly(expected: RegExp, extra: object = {}): Promise<void> {
		fs.writeFileSync(dest, 'old model');
		await assert.rejects(() => download(extra), expected);
		assert.strictEqual(fs.readFileSync(dest, 'utf8'), 'old model');
		assert.deepStrictEqual(fs.readdirSync(dir), ['ggml-base.bin']);
	}

	test('follows a redirect to the CDN and stores the complete file', async () => {
		handler = (req, res) => {
			if (req.url === '/model.bin') {
				res.writeHead(302, { location: 'https://us.aws.cdn.hf.co/cdn.bin' }).end();
			} else {
				res.writeHead(200, { 'content-length': MODEL.length }).end(MODEL);
			}
		};
		const percents: number[] = [];

		await download({ onPercent: (p: number) => percents.push(p) });

		assert.ok(fs.readFileSync(dest).equals(MODEL));
		assert.deepStrictEqual(fs.readdirSync(dir), ['ggml-base.bin']);
		assert.deepStrictEqual(requested, [URL_START, 'https://us.aws.cdn.hf.co/cdn.bin']);
		assert.strictEqual(percents.at(-1), 100);
	});

	test('refuses untrusted and non-HTTPS redirects without requesting them', async () => {
		for (const [location, expected] of [
			['https://attacker.com/x', /untrusted host "attacker\.com"/],
			['http://huggingface.co/x', /only HTTPS/],
		] as const) {
			requested = [];
			handler = (_req, res) => { res.writeHead(302, { location }).end(); };
			await assertFailsCleanly(expected);
			assert.deepStrictEqual(requested, [URL_START]);
		}
	});

	test('stops after too many redirects', async () => {
		handler = (_req, res) => { res.writeHead(302, { location: '/model.bin' }).end(); };
		await assertFailsCleanly(/too many redirects/);
	});

	test('reports an HTTP error', async () => {
		handler = (_req, res) => { res.writeHead(404).end(); };
		await assertFailsCleanly(/HTTP 404/);
	});

	test('fails instead of hanging when the connection is lost mid-download', async () => {
		handler = (_req, res) => {
			res.writeHead(200, { 'content-length': MODEL.length });
			res.write(MODEL.subarray(0, 500_000), () => setTimeout(() => res.destroy(), 20));
		};
		await assertFailsCleanly(/connection was lost/);
	});

	test('fails when the server stops sending data', async () => {
		handler = (_req, res) => {
			res.writeHead(200, { 'content-length': MODEL.length });
			res.write(MODEL.subarray(0, 500_000));
		};
		await assertFailsCleanly(/connection was lost/, { idleTimeoutMs: 100 });
	});

	test('rejects a file too small to be a model', async () => {
		handler = (_req, res) => { res.writeHead(200).end('<html>'); };
		await assertFailsCleanly(/suspiciously small/);
	});

	suite('with another download of the same model running', () => {
		let finishFirst: () => void;
		let first: Promise<void>;

		setup(async () => {
			await new Promise<void>(started => {
				handler = (_req, res) => {
					res.writeHead(200, { 'content-length': MODEL.length });
					res.write(MODEL.subarray(0, 500_000), () => setTimeout(started, 50));
					finishFirst = () => res.end(MODEL.subarray(500_000));
				};
				first = download();
			});
		});

		test('refuses a second one in the same window, and allows it again afterwards', async () => {
			await assert.rejects(() => download(), /already being downloaded/);
			finishFirst();
			await first;
			assert.ok(fs.readFileSync(dest).equals(MODEL));

			handler = (_req, res) => { res.writeHead(200).end(MODEL); };
			await download();
		});

		test('is not disturbed by a failing one in another window', async () => {
			// A fresh module instance has its own state, like a second extension host.
			const id = require.resolve('../../modelDownload');
			const cached = require.cache[id];
			delete require.cache[id];
			const otherWindow = require('../../modelDownload') as typeof import('../../modelDownload');
			require.cache[id] = cached;
			handler = (_req, res) => {
				res.writeHead(200, { 'content-length': MODEL.length });
				res.write(Buffer.alloc(700_000, 9), () => setTimeout(() => res.destroy(), 20));
			};
			await assert.rejects(
				() => otherWindow.downloadModelFile(URL_START, dest, { signal: new AbortController().signal, get }),
				/connection was lost/,
			);

			finishFirst();
			await first;
			assert.ok(fs.readFileSync(dest).equals(MODEL));
			assert.deepStrictEqual(fs.readdirSync(dir), ['ggml-base.bin']);
		});
	});

	test('removes partial files left by a crash, but not recent ones or those of other models', async () => {
		const old = new Date(Date.now() - 2 * 60 * 60 * 1000);
		for (const name of ['ggml-base.bin.old.part', 'ggml-small.bin.old.part']) {
			fs.writeFileSync(path.join(dir, name), 'x');
			fs.utimesSync(path.join(dir, name), old, old);
		}
		fs.writeFileSync(path.join(dir, 'ggml-base.bin.recent.part'), 'x');
		handler = (_req, res) => { res.writeHead(200).end(MODEL); };

		await download();

		assert.deepStrictEqual(fs.readdirSync(dir).sort(), [
			'ggml-base.bin', 'ggml-base.bin.recent.part', 'ggml-small.bin.old.part',
		]);
	});

	test('cancelling keeps the existing model', async () => {
		const controller = new AbortController();
		handler = (_req, res) => {
			res.writeHead(200, { 'content-length': MODEL.length });
			res.write(MODEL.subarray(0, 500_000), () => setTimeout(() => controller.abort(), 20));
		};
		await assertFailsCleanly(/Download failed/, { signal: controller.signal });
	});
});
