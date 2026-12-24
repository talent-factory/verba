#!/usr/bin/env node
/**
 * Transcription quality and latency: whisper.cpp vs. Deepgram (VERBA-86).
 * Uses the VS Code extension's production providers. Usage: see README.md.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const { DeepgramProvider } = require('../dist/index.js');
const { LocalWhisperProvider } = require('../../../out/localWhisperProvider.js');

const { glossary, cases } = JSON.parse(readFileSync(join(here, 'transcription-testset.json'), 'utf8'));
const results = join(here, 'results');
const audioDir = join(results, 'audio');
mkdirSync(audioDir, { recursive: true });

/** Synthesizes the reference once with macOS `say` (16 kHz mono, as whisper expects). */
function audioFor({ id, voice, text }) {
	const file = join(audioDir, `${id}.wav`);
	if (!existsSync(file)) {
		execFileSync('say', ['-v', voice, '-o', file, '--data-format=LEI16@16000', text]);
	}
	return file;
}

/** Case, punctuation and hyphens don't count; "resolve config" for "resolveConfig" does. */
const words = text => text.toLowerCase().replace(/[-–—]/g, ' ').replace(/[^\p{L}\p{N}\s]/gu, '').split(/\s+/).filter(Boolean);

function editDistance(a, b) {
	let row = b.map((_, j) => j + 1);
	a.forEach((x, i) => {
		let diagonal = i;
		let left = i + 1;
		row = row.map((up, j) => {
			const cost = Math.min(up + 1, left + 1, diagonal + (x === b[j] ? 0 : 1));
			diagonal = up;
			left = cost;
			return cost;
		});
	});
	return b.length ? row[b.length - 1] : a.length;
}

const contains = (text, term) => ` ${words(text).join(' ')} `.includes(` ${words(term).join(' ')} `);
const median = values => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];

function backend(spec) {
	if (spec === 'deepgram') {
		const key = process.env.VERBA_DEEPGRAM_API_KEY ?? process.env.DEEPGRAM_API_KEY;
		if (!key) { throw new Error('Set DEEPGRAM_API_KEY or VERBA_DEEPGRAM_API_KEY.'); }
		const store = { get: async () => key, store: async () => {}, delete: async () => {} };
		const provider = new DeepgramProvider(store, file => readFileSync(file), async () => undefined);
		provider.setLanguage('auto'); // the extension's default ("multi")
		return provider;
	}
	const provider = new LocalWhisperProvider();
	provider.setModelPath(resolve(spec));
	provider.setWhisperPath(process.env.WHISPER_CLI ?? '');
	return provider;
}

const log = console.log;
console.log = () => {}; // the providers log every transcript

for (const spec of process.argv.slice(2)) {
	const provider = backend(spec);
	// Warm-up (Metal shaders, file cache, TLS) with a recording that is not measured.
	await provider.transcribe(audioFor({ id: 'warmup', voice: 'Anna', text: 'Dies ist nur eine kurze Probe.' }));
	const rows = [];
	for (const withGlossary of [false, true]) {
		let errors = 0, total = 0, hits = 0, terms = 0;
		const latencies = [];
		const outputs = [];
		for (const testCase of cases) {
			const file = audioFor(testCase);
			const started = performance.now();
			// One request per recording and setting: repeating one would measure a cache.
			const { text } = await provider.transcribe(file, withGlossary ? glossary : undefined);
			latencies.push(performance.now() - started);
			const reference = words(testCase.text);
			const wrong = editDistance(reference, words(text));
			const expected = glossary.filter(term => contains(testCase.text, term));
			const missed = expected.filter(term => !contains(text, term));
			errors += wrong;
			total += reference.length;
			terms += expected.length;
			hits += expected.length - missed.length;
			outputs.push({ id: testCase.id, wer: wrong / reference.length, missed, text });
		}
		rows.push({ withGlossary, wer: errors / total, hits, terms, medianMs: median(latencies), maxMs: Math.max(...latencies), outputs });
		const r = rows.at(-1);
		log(`${spec} glossary=${withGlossary}: WER ${(r.wer * 100).toFixed(1)} %, terms ${hits}/${terms}, median ${Math.round(r.medianMs)} ms, max ${Math.round(r.maxMs)} ms`);
	}
	const name = spec.split(/[\\/]/).pop().replace(/\.bin$/, '');
	writeFileSync(join(results, `transcription-${name}.json`), JSON.stringify(rows, null, 2));
}
