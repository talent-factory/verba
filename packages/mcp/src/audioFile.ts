import { promises as fs } from 'node:fs';
import * as path from 'node:path';

/** Upper bound for one file (Deepgram pre-recorded; keeps memory bounded). */
export const MAX_AUDIO_BYTES = 100 * 1024 * 1024;

type AudioKind = 'wav' | 'mp3' | 'mp4' | 'ogg' | 'flac' | 'webm';

/** Allowed extensions and the container their content must have. */
const EXTENSIONS: Record<string, AudioKind> = {
	'.wav': 'wav',
	'.mp3': 'mp3',
	'.m4a': 'mp4',
	'.mp4': 'mp4',
	'.ogg': 'ogg',
	'.opus': 'ogg',
	'.flac': 'flac',
	'.webm': 'webm',
};

export const ALLOWED_AUDIO_EXTENSIONS = Object.keys(EXTENSIONS);

/** Detects the container from the first bytes; `undefined` if none matches. */
export function sniffAudio(head: Uint8Array): AudioKind | undefined {
	const ascii = (from: number, to: number): string => Buffer.from(head.subarray(from, to)).toString('latin1');
	if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WAVE') { return 'wav'; }
	if (ascii(0, 3) === 'ID3' || (head[0] === 0xff && head.length > 1 && (head[1] & 0xe0) === 0xe0)) { return 'mp3'; }
	if (ascii(4, 8) === 'ftyp') { return 'mp4'; }
	if (ascii(0, 4) === 'OggS') { return 'ogg'; }
	if (ascii(0, 4) === 'fLaC') { return 'flac'; }
	if (head[0] === 0x1a && head[1] === 0x45 && head[2] === 0xdf && head[3] === 0xa3) { return 'webm'; }
	return undefined;
}

/**
 * Validates an audio file path given by an agent and returns its real path.
 * Rejects relative paths, non-files, unknown extensions, content that does not
 * match the extension, empty and oversized files. Symlinks are resolved first,
 * so the checks apply to the real target. Error messages name the problem
 * without echoing file content.
 */
export async function validateAudioFile(input: string): Promise<string> {
	if (!path.isAbsolute(input)) {
		throw new Error('path must be absolute');
	}
	let real: string;
	try {
		real = await fs.realpath(input);
	} catch {
		throw new Error(`audio file not found: ${input}`);
	}
	const stat = await fs.stat(real);
	if (!stat.isFile()) {
		throw new Error(`not a regular file: ${input}`);
	}
	const kind = EXTENSIONS[path.extname(real).toLowerCase()];
	if (!kind) {
		throw new Error(`unsupported audio file type; allowed: ${ALLOWED_AUDIO_EXTENSIONS.join(', ')}`);
	}
	if (stat.size === 0) {
		throw new Error('audio file is empty');
	}
	if (stat.size > MAX_AUDIO_BYTES) {
		throw new Error(`audio file too large (max ${MAX_AUDIO_BYTES / (1024 * 1024)} MB)`);
	}
	const handle = await fs.open(real, 'r');
	try {
		const head = new Uint8Array(16);
		const { bytesRead } = await handle.read(head, 0, head.length, 0);
		if (sniffAudio(head.subarray(0, bytesRead)) !== kind) {
			throw new Error(`file content does not match its ${path.extname(real)} extension`);
		}
	} finally {
		await handle.close();
	}
	return real;
}

/**
 * `AudioBytesReader` for core's DeepgramProvider (path already validated).
 *
 * Returns the Node `Buffer` itself, not a copy as plain `Uint8Array`:
 * `@deepgram/sdk` (4.x) accepts a file source only if `Buffer.isBuffer()` holds
 * (or it is a read stream) and rejects anything else with "Unknown
 * transcription source type" before sending a request (VERBA-55).
 */
export async function readAudioBytes(file: string): Promise<Buffer> {
	return fs.readFile(file);
}
