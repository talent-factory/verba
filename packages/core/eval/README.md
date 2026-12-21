# Cleanup quality: local models vs. Claude (VERBA-15)

A fixed testset (`cleanup-testset.json`, 32 synthetic German/English
transcripts) and a runner that sends each case through core's production
prompt (`buildCleanupPrompt`; `buildLocalCleanupMessages` for Ollama) to Claude or to an Ollama model and checks the
output with simple rules: required words, forbidden words (fillers, the
corrected-away value, spoken commands), and a length limit against answering
or executing the dictation instead of cleaning it. The checks do not judge
fluency; read the outputs in `results/` (git-ignored) for that.

```bash
npm run compile:core
ollama pull qwen3:4b-instruct
# Claude needs ANTHROPIC_API_KEY (or VERBA_ANTHROPIC_API_KEY) in the environment.
node packages/core/eval/run-cleanup-eval.mjs claude ollama:qwen3:4b-instruct ollama:gemma3:4b
```

Results of 2026-12-20 (Apple M4 Pro, Ollama 0.40, warm model) are in
`docs/macos/usage.md` → "Measured quality". They decided the defaults: Ollama
instead of an embedded llama.cpp (a second ggml next to whisper-rs, plus
bundling/signing), `qwen3:4b-instruct` as the local model, Claude as the
default provider.

VERBA-77 (2026-12-21) added 7 `mixed-language` cases (German with English
sentences and the reverse, with and without a language hint, plus two guards
that must still translate). A case can set `"language": null` (no detected
language, as for a recording Deepgram tags with two languages) and
`selectedText`. `EVAL_ONLY=<regex>` runs only the matching case ids:

```bash
EVAL_ONLY=mixed node packages/core/eval/run-cleanup-eval.mjs claude
```

VERBA-80 (2026-12-21): `ollama:` backends get `buildLocalCleanupMessages`, the
messages `LocalCleanupService` sends — core's shared prompt plus, for a plain
cleanup (no template or *Freitext*, no `outputLanguage`, no selection),
mixed-language example turns, a clean-only reminder and a misheard-glossary
hint (not for a custom Freitext prompt or a main language other than de/en). Claude keeps `buildCleanupPrompt` alone. A `Freitext` case sets
`plainCleanup` as `cleanupContextFor` does. A new case `en-glossary-untouched`
(32 in all) checks that a glossary next to a transcript without its terms
changes nothing. Keep the examples in `localCleanup.ts` unlike the testset.
Result: `qwen3:4b-instruct` 28/32 (6 of 7 mixed cases), Claude 32/32.
