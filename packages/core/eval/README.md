# Cleanup quality: local models vs. Claude (VERBA-15)

A fixed testset (`cleanup-testset.json`, 24 synthetic German/English
transcripts) and a runner that sends each case through core's production
prompt (`buildCleanupPrompt`) to Claude or to an Ollama model and checks the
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
