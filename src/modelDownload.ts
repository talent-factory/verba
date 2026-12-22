/** Downloads whisper model files. Free of `vscode`, so it is unit-testable. */

import * as fs from 'fs';
import * as https from 'https';
import * as path from 'path';
import { randomUUID } from 'crypto';
import type { IncomingMessage } from 'http';
import { Transform } from 'stream';
import { pipeline } from 'stream/promises';
import { isTrustedDownloadHost } from './extensionHelpers';

const MAX_REDIRECTS = 5;
/** GGML models are always larger; a smaller file is an error page or the like. */
const MIN_MODEL_BYTES = 1_000_000;
/** A running download writes at least every `idleTimeoutMs`, so an older partial file was left by a crash. */
const STALE_PART_MS = 60 * 60 * 1000;

/** Destinations this window is downloading to. */
const activeDownloads = new Set<string>();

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
 * Downloads `url` to `destPath`. The data goes to a `.part` file next to it and
 * is renamed only when complete, so `destPath` never holds a partial model and
 * an existing one survives a failed or cancelled download. The `.part` name is
 * unique, because all VS Code windows share the directory. Every redirect must
 * be HTTPS and stay on a trusted host. Rejects when `signal` aborts, or when
 * this window is already downloading to `destPath`.
 */
export async function downloadModelFile(url: string, destPath: string, options: ModelDownloadOptions): Promise<void> {
	const { signal, onPercent } = options;
	if (activeDownloads.has(destPath)) {
		throw new Error('This model is already being downloaded.');
	}
	activeDownloads.add(destPath);
	const partPath = `${destPath}.${randomUUID()}.part`;
	try {
		await removeStaleParts(destPath);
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
		await pipeline(res, counter, fs.createWriteStream(partPath, { flags: 'wx' }), { signal });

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
	} finally {
		activeDownloads.delete(destPath);
	}
}

/** Removes partial files of `destPath` that a crashed window left behind (up to 1.6 GB each). */
async function removeStaleParts(destPath: string): Promise<void> {
	const dir = path.dirname(destPath);
	const prefix = `${path.basename(destPath)}.`;
	try {
		for (const name of await fs.promises.readdir(dir)) {
			if (!name.startsWith(prefix) || !name.endsWith('.part')) {
				continue;
			}
			const file = path.join(dir, name);
			if (Date.now() - (await fs.promises.stat(file)).mtimeMs > STALE_PART_MS) {
				await fs.promises.rm(file, { force: true });
			}
		}
	} catch (err: unknown) {
		console.warn('[Verba] Failed to remove old partial downloads:', err);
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
