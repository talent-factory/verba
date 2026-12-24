# Evaluations

- [Cleanup quality](#cleanup-quality-local-models-vs-claude-verba-15): `run-cleanup-eval.mjs`
- [Transcription quality and latency](#transcription-whispercpp-vs-deepgram-verba-86): `run-transcription-eval.mjs`

# Cleanup quality: local models vs. Claude (VERBA-15)

A fixed testset (`cleanup-testset.json`, 47 synthetic German/English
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
that must still translate). A case can set `"language": null` (no language
hint: hosts pass none for a recording that mixes languages) and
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

VERBA-91 (2026-12-22): the prompt lists the glossary as a JSON array marked as
data. Result: `qwen3:4b-instruct` 28/32 (the same four failures as before),
Claude 32/32. The three glossary cases now also fail when a quote from the list
leaks into the output. Three new cases (35 in all) use terms that JSON must
escape (`C:\temp`, `Say "hi"`); both models return them without the escapes.
Full run with them: `qwen3:4b-instruct` 31/35 (the same four failures), Claude
34/35 (`tpl-commit`, length ratio 1.62 over the limit of 1.6; no glossary, so
its prompt is unchanged). No case holds an instruction-like term, so the result
shows that terms did not regress, not how well the delimiting protects.

VERBA-94 (2026-12-23): the prompt lists the expansions as a JSON array marked as
data. Five new expansion cases (40 in all): a whole sentence, quotes, a
backslash, a multi-line signature, and abbreviations nobody dictated. Before the
change (35 cases, two runs): Claude 34/35 and 35/35 (`mixed-freitext-tagged-de`
flips between runs), `qwen3:4b-instruct` 31/35; of the expansion cases both
failed only `en-expansion-quotes`, because quotes were turned into single
quotes. After: Claude 40/40 (two runs), `qwen3:4b-instruct` 36/40 (the same four
failures as before). Two more cases (42 in all) hold an instruction-like long
form, once not dictated and once dictated; both models treat it as text: Claude
42/42, `qwen3:4b-instruct` 38/42. They are a measurement, not a proof: the
prompt before the change was not run on them, and in a separate small probe
neither model followed such a text even with the old prompt.

VERBA-89 (2026-12-23): five `selection` cases (47 in all, with the VERBA-94 cases) with `selectedText`
under *Freitext*, *Transform Selection*, *E-Mail* and *JavaDoc*. Run alone
(`EVAL_ONLY=selection`), twice: Claude 5/5, `qwen3:4b-instruct` 5/5. They show
that under *Freitext* the selection does not leak into the dictated text.

# Transcription: whisper.cpp vs. Deepgram (VERBA-86)

`transcription-testset.json` holds 12 reference texts (German and English)
and a glossary. The runner speaks them once with macOS `say` into
`results/audio/` (git-ignored), sends each recording through the VS Code
extension's production providers without and with the glossary, and prints
word error rate, glossary terms spelled right and latency. Case, punctuation
and hyphens are ignored; transcripts are in `results/`.

```bash
npm run compile
# Deepgram needs DEEPGRAM_API_KEY (or VERBA_DEEPGRAM_API_KEY) and is billed (about 3 min of audio).
node packages/core/eval/run-transcription-eval.mjs deepgram /path/to/ggml-base.bin /path/to/ggml-small.bin
```

Set `WHISPER_CLI` to test a binary outside the usual locations. Run backends
one after another on an otherwise idle machine. No request is
repeated within a run, because Deepgram answered an immediately repeated
one about three times faster; leave some minutes between two Deepgram runs.
The macOS measurement in `docs/macos/usage.md` used one private recording
that is not in the repository, so it could not be reused.
Results 2026-12-22: `docs/vscode/offline.md` → "Measured Quality and Latency".
