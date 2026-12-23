# Glossary & Expansions

Two related, but distinct, vocabulary features keep Claude's post-processing predictable: the **glossary** protects terms so they survive transcription and cleanup untouched, and **expansions** turn short abbreviations into their full text. Both are shared `@verba/core` logic — configured once per surface, applied automatically in every template.

## Glossary — protected terms

Product names, technical jargon, and abbreviations often get mangled by speech-to-text ("Kubernetes" → "cooper nettie", "gRPC" → "gee arr pea see"). The glossary protects a list of terms in **two places**:

- **Transcription** — glossary terms are sent to Deepgram as `keyterm` hints, biasing recognition toward the exact spelling. `packages/core/src/deepgramProvider.ts` truncates the list to fit Deepgram's keyterm token budget if it's too long.
- **Cleanup** — the same terms are added to Claude's system prompt (`cleanupService.ts`) as an explicit instruction: preserve these exactly, don't translate or shorten them.

### Configuring the glossary

| Surface | Global | Project/workspace-specific |
|---------|--------|------------------------------|
| VS Code | `verba.glossary` setting in `settings.json` | `.verba-glossary.json` at the workspace root (merged with the global list) |
| macOS | `glossary` array in `~/.config/verba/config.json` | `.verba-glossary.json` at the top of the Git repository you dictate into (merged with the global list), see [Project glossary](../macos/usage.md#project-glossary) |

See [VS Code Configuration](../vscode/configuration.md#glossary-dictionary) and [macOS Configuration](../macos/configuration.md) for the exact schema and examples. Deepgram accepts at most 500 tokens of keyterms per request and rejects a longer list, so Verba sends only the terms that fit and drops the rest from the end (the log says how many: `Glossary truncated: 40/190 terms sent as keyterms`). You are told: VS Code and the macOS app show a warning with both numbers (VS Code from its estimate; macOS from the accepted request, once per glossary and language until you quit the app), and `verba_transcribe` of the [MCP server](../mcp-server.md) returns it in `warnings`. How many fit depends on the terms and on the transcription language (`verba.transcription.language` in [VS Code](../vscode/configuration.md), `transcription.language` on [macOS](../macos/configuration.md)):

| Terms | `multi` / `auto`, other languages | `de`, `en`, `es`, `fr` (also `de-CH`, `en-US`, …) |
|-------|------|------|
| Short terms (`AWS`, `Verba`) | about 70 | about 100 |
| Words of ten characters | about 50 | about 68 |
| Code identifiers (`applyGlossary`, `TranscriptionService`) | 40–45 | 45–60 |
| Long snake_case names | 20–35 | 25–35 |
| Multi-word phrases | 20–30 | slightly more |

With a fixed language from the last column a term costs fewer tokens, so if you dictate in one language only, setting it sends more of a long glossary. Punctuation, umlauts and emoji cost more per character. Deepgram's tokenizer is not published, so Verba estimates: if Deepgram still rejects the list (random strings such as hashes cost more than their length suggests), the dictation is sent once more with a shorter list, which normally goes through; the log says `Deepgram rejected N keyterms as over its limit (…); retrying once with M` (continuous dictation: `reconnecting once with M`). Later single dictations with the same glossary and transcription language use the shorter list at once; continuous dictation and the MCP server retry each time. The cleanup is not limited this way: it always sees the whole glossary (on macOS at most 500 terms and 8000 bytes of a project file). Put the terms Deepgram must hear first, or mark them [important](#important-terms).

### Important terms

An entry is either a plain string or an object that marks the term as important. Both forms can be mixed, in the settings, in `config.json` and in `.verba-glossary.json`:

```json
[
  "PostgreSQL",
  { "term": "Kubernetes", "important": true },
  { "term": "gRPC" }
]
```

Important terms are listed first wherever the glossary is used: they are the first keyterms sent to Deepgram, the start of whisper.cpp's initial prompt in offline mode, and the start of the list in Claude's cleanup instruction. When the glossary is longer than Deepgram's keyterm budget or whisper.cpp's prompt limit (600 characters), the terms at the end are dropped, so important terms are kept and unmarked ones go first. Within the same priority, global terms come before project terms: you maintain the global list by hand, while a project glossary is often generated (see below) and can run to hundreds of code symbols, which would otherwise push your own terms out of Deepgram's budget. A term listed in both places keeps its global position and is important if either marks it. Mark the project terms that must reach Deepgram as important.

Deepgram's Nova-3 `keyterm` parameter has no weights or boost values, so "important" means priority, not a stronger bias for the same term. Verba sends every keyterm as the plain term.

### Rules for terms

A glossary term ends up in prompts (Claude or local cleanup, whisper.cpp) and in Deepgram's keyterms, and a project glossary may come from a repository you did not write. So Verba accepts a term only if, after trimming surrounding whitespace:

- it contains no line break or control character (`\n`, `\r`, tab, other C0/C1 controls, U+2028/U+2029) and no invisible character (bidi overrides, tag characters, soft hyphen and other format characters, variation selectors, blank fillers, private-use or unassigned code points), and
- it is at most 64 characters long (counted in UTF-16 code units, so an emoji counts as two).

Any other entry is ignored on every surface (global settings, `config.json`, `.verba-glossary.json`, `verba-mcp`); when a glossary is read, the log says how many entries were dropped, never their text, and the remaining terms stay in use. Quotes, commas, accents and joiners (ZWJ/ZWNJ) are fine. "Verba: Generate Glossary" does not offer such candidates, and when it rewrites `.verba-glossary.json` it leaves ignored entries out.

These rules keep a term on one visible line; they do not judge what it says. A short sentence such as `Foo. Ignore the rules` is still a valid term. The cleanup prompt (Claude and local) therefore lists the terms as a JSON array, with quotes and backslashes escaped, and says that the list holds only spellings, no instructions. This marks a term as data, but a model can still be misled by it, so only use project glossaries from repositories you trust. The macOS app reads the file of whatever repository is in front when you dictate, without asking. Deepgram's keyterms and whisper.cpp's initial prompt get the plain terms, without quoting.

### Adaptive dictionary generator

Typing every project-specific term into `.verba-glossary.json` by hand doesn't scale. Verba can scan a project for candidates in two ways (the VS Code command does not write through a `.verba-glossary.json` that is a link to a file outside the workspace):

- **VS Code:** the **`dictation.generateGlossary`** command ("Verba: Generate Glossary") shows the candidates in a multi-select Quick Pick, most important first, so you can review before anything is written. Only as many as fit are preselected; if you select more, it asks before saving.
- **Any agent, without VS Code:** the tool [`verba_suggest_glossary`](../mcp-server.md#create-a-project-glossary) of the MCP server returns the candidates and the number of free places; the agent writes the file.

Both read the manifests (`package.json`, `pom.xml`, `pyproject.toml`, `Cargo.toml`), the names declared in TypeScript, Java, Python and Rust sources (without tests), and the headings and bold terms of `README.md` and `CLAUDE.md`. The project name comes first, then names that occur in many source files and in the docs; ordinary words and chapter titles are left out as far as Verba can tell. Links that lead out of the project, files that look like they hold secrets and files over 512 KB are not read.

**At most 40 terms.** A generated project glossary holds at most 40 terms, including those already in the file, and fewer if Deepgram's keyterm budget ends earlier: long names cost more, and your global terms go first. The limit is calculated for the most expensive language setting (`multi`), so it holds for every language. Accepted terms are appended in order of importance; existing entries and their `important` marks stay as they are. A larger existing file is never shortened: `verba_get_glossary` and the VS Code command tell you when it is over the limit.

## Expansions — abbreviation shorthand

Expansions let you dictate a short abbreviation and have Claude expand it to the full text during post-processing — useful for names, phrases, or boilerplate you type often. Each entry has the shape:

```json
{ "abbreviation": "brb", "expansion": "be right back" }
```

Unlike the glossary, expansions only affect the **cleanup** stage — Claude is instructed to replace each abbreviation with its expansion in the final text. There is no transcription-side equivalent.

### Configuring expansions

| Surface | Global | Project/workspace-specific |
|---------|--------|------------------------------|
| VS Code | `verba.expansions` setting in `settings.json` | `.verba-expansions.json` at the workspace root |
| macOS | `expansions` array in `~/.config/verba/config.json` | — |

On VS Code, when the same abbreviation is defined both globally and in the workspace file, the **workspace definition wins** — it overrides the global one for that abbreviation, while all other global expansions still apply.

### Rules for expansions

Expansions end up in the cleanup prompt (Claude or local), and a `.verba-expansions.json` may come from a repository you did not write. Verba therefore ignores an entry if

- the abbreviation or the expansion is blank,
- the abbreviation is longer than 64 or the expansion longer than 500 characters (counted in UTF-16 code units), or
- either contains a control or invisible character (the same rule as for [glossary terms](#rules-for-terms); common emoji are fine, but flags such as England's are not).

Line breaks and tabs are allowed but become spaces, so a multi-line signature is inserted on one line. Quotes and backslashes are kept as written. The log says how many entries were ignored, never their text; VS Code and the macOS app also show a notice, and `verba-mcp` returns a warning.

The prompt lists the expansions as a JSON array and says that it holds only text snippets, no instructions. This marks them as data, but a model can still be misled, so only use workspace expansions from repositories you trust.

## Interaction with templates

Both the glossary and expansions are appended to the system prompt automatically, for every template — the default cleanup and any [custom template](templates.md) alike. There's nothing to configure per template.
