/** Downloads whisper model files. Free of `vscode`, so it is unit-testable. */

import * as fs from 'fs';
import * as https from 'https';
import type { IncomingMessage } from 'http';
import { Transform } from 'stream';
import { pipeline } from 'stream/promises';
import { isTrustedDownloadHost } from './extensionHelpers';

const MAX_REDIRECTS = 5;
/** GGML models are always larger; a smaller file is an error page or the like. */
const MIN_MODEL_BYTES = 1_000_000;

export interface ModelDownloadOptions {
	signal: AbortSignal;
	/** Called with the percentage (1–100) each time it grows. */
	onPercent?: (percent: number) => void;
	/** Gives up when no data arrives for this long. */
	idleTimeoutMs?: number;
	/** Injected by tests. */
	get?: typeof https.get;
}

/**
 * Downloads `url` to `destPath`. The data goes to `<destPath>.part` and is
 * renamed only when complete, so `destPath` never holds a partial model and an
 * existing one survives a failed or cancelled download. Every redirect must be
 * HTTPS and stay on a trusted host. Rejects when `signal` aborts.
 */
export async function downloadModelFile(url: string, destPath: string, options: ModelDownloadOptions): Promise<void> {
	const { signal, onPercent } = options;
	const partPath = `${destPath}.part`;
	try {
		const res = await openFollowingRedirects(url, options);
		const totalBytes = parseInt(res.headers['content-length'] || '0', 10);
		let received = 0;
		let lastPercent = 0;
		const counter = new Transform({
			transform(chunk: Buffer, _encoding, done) {
				received += chunk.length;
				const percent = totalBytes > 0 ? Math.floor((received / totalBytes) * 100) : 0;
				if (percent > lastPercent) {
					lastPercent = percent;
					onPercent?.(percent);
				}
				done(null, chunk);
			},
		});
		await pipeline(res, counter, fs.createWriteStream(partPath), { signal });

		if (totalBytes > 0 && received !== totalBytes) {
			throw new Error(`incomplete, received ${received} of ${totalBytes} bytes. Please try again.`);
		}
		if (received < MIN_MODEL_BYTES) {
			throw new Error(`the file is suspiciously small (${received} bytes). Please try again.`);
		}
		await fs.promises.rename(partPath, destPath);
	} catch (err: unknown) {
		await fs.promises.rm(partPath, { force: true }).catch((cleanupErr: unknown) => {
			console.warn('[Verba] Failed to remove partial download:', cleanupErr);
		});
		const code = (err as NodeJS.ErrnoException).code;
		if (code === 'ECONNRESET' || code === 'ERR_STREAM_PREMATURE_CLOSE') {
			throw new Error('Download failed: the connection was lost. Please try again.');
		}
		throw new Error(`Download failed: ${err instanceof Error ? err.message : String(err)}`);
	}
}

async function openFollowingRedirects(url: string, options: ModelDownloadOptions): Promise<IncomingMessage> {
	let current = url;
	for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects++) {
		if (!current.startsWith('https://')) {
			throw new Error('only HTTPS URLs are allowed');
		}
		if (!isTrustedDownloadHost(current)) {
			throw new Error(`redirect to untrusted host "${new URL(current).hostname}"`);
		}
		const res = await request(current, options);
		const status = res.statusCode ?? 0;
		if (status === 200) {
			return res;
		}
		res.resume();
		if (status < 300 || status >= 400 || !res.headers.location) {
			throw new Error(`HTTP ${status}`);
		}
		current = new URL(res.headers.location, current).href;
	}
	throw new Error('too many redirects');
}

function request(url: string, { signal, get = https.get, idleTimeoutMs = 30_000 }: ModelDownloadOptions): Promise<IncomingMessage> {
	return new Promise((resolve, reject) => {
		const req = get(url, { signal }, resolve);
		req.on('error', reject);
		// Also covers the body: the socket stays the same until the response ends.
		req.setTimeout(idleTimeoutMs, () => {
			req.destroy(Object.assign(new Error('no data received'), { code: 'ECONNRESET' }));
		});
	});
}
