import * as assert from 'assert';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';

import { DeepgramProvider } from '@verba/core';

import { MAX_AUDIO_BYTES, readAudioBytes, sniffAudio, validateAudioFile } from '../../audioFile';
import { ReadOnlySecretStore, staticKeySource } from '../../secrets';
import { installFakeDeepgramFetch } from '../fakeDeepgramFetch';
import { tinyWav, tmpDir } from '../helpers';

suite('validateAudioFile', () => {
	let dir: string;

	suiteSetup(async () => {
		dir = await tmpDir();
	});

	test('accepts a valid WAV and returns its real path', async () => {
		const file = path.join(dir, 'ok.wav');
		await fs.writeFile(file, tinyWav());
		assert.strictEqual(await validateAudioFile(file), await fs.realpath(file));
	});

	test('rejects a relative path', async () => {
		await assert.rejects(validateAudioFile('ok.wav'), /absolute/);
	});

	test('rejects a missing file and a directory', async () => {
		await assert.rejects(validateAudioFile(path.join(dir, 'missing.wav')), /not found/);
		const sub = path.join(dir, 'sub.wav');
		await fs.mkdir(sub);
		await assert.rejects(validateAudioFile(sub), /not a regular file/);
	});

	test('rejects an unknown extension', async () => {
		const file = path.join(dir, 'notes.txt');
		await fs.writeFile(file, 'hello');
		await assert.rejects(validateAudioFile(file), /unsupported/);
	});

	test('rejects content that does not match the extension', async () => {
		const file = path.join(dir, 'fake.wav');
		await fs.writeFile(file, 'not really audio at all');
		await assert.rejects(validateAudioFile(file), /does not match/);
	});

	test('rejects an empty file', async () => {
		const file = path.join(dir, 'empty.wav');
		await fs.writeFile(file, '');
		await assert.rejects(validateAudioFile(file), /empty/);
	});

	test('rejects a file over the size limit', async () => {
		const file = path.join(dir, 'big.wav');
		const handle = await fs.open(file, 'w');
		await handle.write(tinyWav(), 0, 44, 0);
		await handle.truncate(MAX_AUDIO_BYTES + 1);
		await handle.close();
		await assert.rejects(validateAudioFile(file), /too large/);
	});

	test('a .wav symlink to a non-audio file is checked against its real target', async () => {
		const secret = path.join(dir, 'id_rsa');
		await fs.writeFile(secret, '-----BEGIN PRIVATE KEY-----');
		const link = path.join(dir, 'innocent.wav');
		await fs.symlink(secret, link);
		await assert.rejects(validateAudioFile(link), /unsupported/);
	});
});

suite('sniffAudio', () => {
	test('recognises the supported containers', () => {
		const b = (s: string, at = 0): Uint8Array => { const x = Buffer.alloc(16); x.write(s, at, 'latin1'); return x; };
		assert.strictEqual(sniffAudio(tinyWav()), 'wav');
		assert.strictEqual(sniffAudio(b('ID3')), 'mp3');
		assert.strictEqual(sniffAudio(Uint8Array.from([0xff, 0xfb, 0x90, 0x00])), 'mp3');
		assert.strictEqual(sniffAudio(b('ftyp', 4)), 'mp4');
		assert.strictEqual(sniffAudio(b('OggS')), 'ogg');
		assert.strictEqual(sniffAudio(b('fLaC')), 'flac');
		assert.strictEqual(sniffAudio(Uint8Array.from([0x1a, 0x45, 0xdf, 0xa3])), 'webm');
		assert.strictEqual(sniffAudio(b('hello')), undefined);
	});
});

// VERBA-55: @deepgram/sdk accepts a file source only if Buffer.isBuffer() holds;
// a plain Uint8Array failed with "Unknown transcription source type".
suite('readAudioBytes', () => {
	let file: string;

	suiteSetup(async () => {
		file = path.join(await tmpDir(), 'speech.wav');
		await fs.writeFile(file, tinyWav());
	});

	test('returns a Node Buffer with the file content', async () => {
		const bytes = await readAudioBytes(file);
		assert.ok(Buffer.isBuffer(bytes), 'the Deepgram SDK only accepts a Buffer');
		assert.ok(bytes.equals(tinyWav()));
	});

	test('core DeepgramProvider sends the file through the real SDK', async () => {
		const fake = installFakeDeepgramFetch();
		try {
			const secrets = new ReadOnlySecretStore(staticKeySource({ deepgram: 'test-key' }));
			const provider = new DeepgramProvider(secrets, readAudioBytes, async () => undefined);
			provider.setLanguage('de');
			const result = await provider.transcribe(file);
			assert.strictEqual(result.text, `fake transcript of ${tinyWav().length} bytes`);
			assert.strictEqual(fake.calls.length, 1);
			assert.match(fake.calls[0].url, /\/v1\/listen\?.*model=nova-3/);
		} finally {
			fake.restore();
		}
	});
});
