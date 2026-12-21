#!/usr/bin/env node
// Cleanup quality comparison: Claude (production model) vs. local models via Ollama.
// Uses core's real prompt builders from dist, so every backend gets exactly what
// production sends: `buildCleanupPrompt` for Claude, `buildLocalCleanupMessages`
// (the same prompt plus local-only example turns, VERBA-80) for Ollama.
// Run `npm run compile:core` first.
//
//   node packages/core/eval/run-cleanup-eval.mjs claude ollama:qwen3:1.7b ollama:qwen3:4b
//
// Claude needs ANTHROPIC_API_KEY or VERBA_ANTHROPIC_API_KEY in the environment
// (never written to the output). Writes eval/results/<backend>.json and prints a summary.
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const core = require(join(here, '..', 'dist', 'index.js'));
const { buildCleanupPrompt, buildLocalCleanupMessages, DEFAULT_TEMPLATES, PLAIN_CLEANUP_TEMPLATE_NAME, stripOuterCodeFence } = core;

// EVAL_ONLY=<regex> runs only the cases whose id matches (for prompt iteration).
const only = process.env.EVAL_ONLY ? new RegExp(process.env.EVAL_ONLY) : null;
const testset = JSON.parse(readFileSync(join(here, 'cleanup-testset.json'), 'utf8')).cases.filter(c => !only || only.test(c.id));
const OLLAMA_URL = process.env.OLLAMA_URL ?? 'http://127.0.0.1:11434';
const CLAUDE_MODEL = 'claude-haiku-4-5-20251001';

function requestFor(c) {
	const tpl = c.template ? DEFAULT_TEMPLATES.find(t => t.name === c.template) : undefined;
	if (c.template && !tpl) throw new Error(`unknown template ${c.template}`);
	// Production hosts pass the detected (or fixed cleanup) language; mirror that
	// (case id prefix `en-` = English, everything else German). `"language": null`
	// = no detected language, as for a recording Deepgram tags with two languages.
	const detectedLanguage = 'language' in c ? (c.language ?? undefined) : (c.id.startsWith('en-') ? 'en' : 'de');
	// `plainCleanup` as `cleanupContextFor` marks the bundled "Freitext" template.
	const plainCleanup = c.template === PLAIN_CLEANUP_TEMPLATE_NAME || undefined;
	const context = { templatePrompt: tpl?.prompt, plainCleanup, outputLanguage: c.outputLanguage, detectedLanguage, selectedText: c.selectedText };
	const args = [c.input, context, c.glossary ?? [], c.expansions ?? []];
	return { prompt: buildCleanupPrompt(...args), messages: buildLocalCleanupMessages(...args) };
}

async function runClaude({ prompt: { systemPrompt, userMessage } }) {
	const key = process.env.ANTHROPIC_API_KEY || process.env.VERBA_ANTHROPIC_API_KEY;
	if (!key) throw new Error('no Anthropic key in environment');
	const res = await fetch('https://api.anthropic.com/v1/messages', {
		method: 'POST',
		signal: AbortSignal.timeout(30_000),
		headers: { 'content-type': 'application/json', 'x-api-key': key, 'anthropic-version': '2023-06-01' },
		body: JSON.stringify({ model: CLAUDE_MODEL, max_tokens: 4096, system: systemPrompt, messages: [{ role: 'user', content: userMessage }] }),
	});
	if (!res.ok) throw new Error(`claude HTTP ${res.status}`);
	const j = await res.json();
	return j.content?.[0]?.text ?? '';
}

async function runOllama(model, { messages }) {
	const res = await fetch(`${OLLAMA_URL}/api/chat`, {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		signal: AbortSignal.timeout(30_000),
		body: JSON.stringify({
			model, stream: false, think: false, keep_alive: '10m',
			options: { temperature: 0, num_ctx: 8192 },
			messages,
		}),
	});
	if (!res.ok) throw new Error(`ollama HTTP ${res.status}: ${await res.text()}`);
	const j = await res.json();
	return j.message?.content ?? '';
}

function score(c, out) {
	const o = out.toLowerCase();
	const fails = [];
	for (const s of c.mustContain ?? []) if (!o.includes(s.toLowerCase())) fails.push(`missing "${s}"`);
	for (const group of c.any ?? []) if (!group.some(s => o.includes(s.toLowerCase()))) fails.push(`missing one of ${JSON.stringify(group)}`);
	for (const s of c.mustNotContain ?? []) if (o.includes(s.toLowerCase())) fails.push(`contains "${s}"`);
	const ratio = out.length / c.input.length;
	if (c.maxLengthRatio && ratio > c.maxLengthRatio) fails.push(`length ratio ${ratio.toFixed(2)} > ${c.maxLengthRatio}`);
	if (/<\/?transcript>|<think>/i.test(out)) fails.push('leaked tags');
	return fails;
}

const backends = process.argv.slice(2);
if (backends.length === 0) { console.error('usage: run-cleanup-eval.mjs claude ollama:<model> …'); process.exit(2); }
mkdirSync(join(here, 'results'), { recursive: true });

for (const b of backends) {
	const call = b === 'claude' ? runClaude : b.startsWith('ollama:') ? p => runOllama(b.slice(7), p) : null;
	if (!call) throw new Error(`unknown backend ${b}`);
	if (b !== 'claude') await call({ messages: [{ role: 'system', content: 'Reply with OK.' }, { role: 'user', content: 'OK' }] }); // warm-up / model load
	const rows = [];
	for (const c of testset) {
		const t0 = performance.now();
		let out, error;
		try { out = stripOuterCodeFence((await call(requestFor(c))).trim()); } catch (e) { error = String(e.message ?? e); out = ''; }
		const ms = Math.round(performance.now() - t0);
		const fails = error ? [`error: ${error}`] : score(c, out);
		rows.push({ id: c.id, category: c.category, pass: fails.length === 0, fails, ms, output: out });
	}
	const passed = rows.filter(r => r.pass).length;
	const ms = rows.map(r => r.ms).sort((a, z) => a - z);
	const median = ms[Math.floor(ms.length / 2)];
	writeFileSync(join(here, 'results', `${b.replace(/[:/]/g, '_')}.json`), JSON.stringify({ backend: b, passed, total: rows.length, medianMs: median, rows }, null, 2) + '\n');
	console.log(`${b}: ${passed}/${rows.length} passed, median ${median} ms, max ${ms[ms.length - 1]} ms`);
	for (const r of rows.filter(r => !r.pass)) console.log(`  ✗ ${r.id}: ${r.fails.join('; ')}`);
}
