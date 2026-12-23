# MCP Server

`verba-mcp` exposes Verba to AI agents such as Claude Code through the
[Model Context Protocol](https://modelcontextprotocol.io). An agent can
transcribe an audio file with your templates and glossary, read the glossary,
and (opt-in) search your macOS dictation history. Every tool **returns text to
the agent**; none types, pastes or sends anything anywhere.

The server lives in `packages/mcp` (`@verba/mcp`, not published to npm) and
reuses `@verba/core`, so transcription and cleanup behave exactly like
dictation in the hosts.

## Tools

| Tool | What it does |
|------|--------------|
| `verba_transcribe` | Transcribes an audio file with Deepgram Nova-3 and cleans it up with Claude using a Verba template. Input: `path` (absolute; `.wav`, `.mp3`, `.m4a`, `.mp4`, `.ogg`, `.opus`, `.flac`, `.webm`; max 100 MB; the timeout grows with the file size, and a timed-out Deepgram request cannot be cancelled, so it may still be billed), optional `template`, `cleanup` (`false` = raw transcript), `language` (e.g. `de`, `es-419`, or `multi`/`auto` to detect it; for transcription and cleanup; overrides `language`/`transcription.language` in `config.json`), `projectRoot` (adds that project's `.verba-glossary.json`). Returns `text`, `rawTranscript`, `cleaned`, `template`, `detectedLanguage` (the language Deepgram found; for a recording that mixes languages the one with the most words; absent when none was reported), `warnings` (among others: how many glossary terms Deepgram did not get because of its keyterm limit). |
| `verba_list_templates` | Lists the templates from `~/.config/verba/config.json` (or the bundled defaults) and the active one. |
| `verba_get_glossary` | Global terms from `config.json` plus the project terms from `.verba-glossary.json` in `projectRoot`, merged (global first, important terms of either source before both). With `projectRoot` also `projectTermsSent` (how many project terms Deepgram gets), `projectTermLimit` (40, or the number that fits when not all are sent), and a warning when the file is over that limit. |
| `verba_suggest_glossary` | Scans the project in `projectRoot` and returns `candidates` for its `.verba-glossary.json` (most important first, without terms the glossary has), `existing`, `limit` (at most 40) and `free` (how many may be added). Writes nothing; the agent writes the file. No API keys, no network, no cost. |
| `verba_list_history` | *Opt-in, macOS.* Recent dictations from the macOS app's history, newest first (`limit` ≤ 100, `offset`). |
| `verba_search_history` | *Opt-in, macOS.* Full-text search over raw and cleaned text (substring match, taken literally). If the system `sqlite3` cannot read the app's full-text index (macOS before 14 ships sqlite3 < 3.42), it searches without the index and says so in `notice`; that search, like any query under 3 characters, ignores case only for A–Z and Latin-1 letters (Ä/ä, É/é), so it can miss entries the index would find. |

`verba_transcribe` uses your own API keys, so Deepgram and Anthropic charge
you for each call; there is no cost tracking in the server. If the cleanup
fails or times out (30 s), the raw transcript comes back with a warning. With
`transcription.provider: "local"` the tool refuses instead of silently using
the cloud; so it does with any other value but `deepgram` and with a
`config.json` that cannot be read.
With `cleanup.provider: "local"` (VERBA-15) the cleanup runs through Ollama on
`127.0.0.1:11434` with `cleanup.localModel` and no Anthropic key is needed; if
Ollama is not running, the model is missing, or its answer is discarded (empty,
or far longer than the dictation under the *Freitext* template), the raw
transcript comes back with `cleaned: false`, a warning, and nothing goes to
Claude. A `cleanup.provider` other than `claude`/`local`, and a `config.json`
that cannot be read, skip the cleanup the same way. Unlike the macOS app there
is no automatic offline fallback.

## Setup

Build once (and after each update):

```bash
just mcp-compile          # = npm run compile:mcp
```

### stdio (recommended)

Claude Code starts the server per session; nothing listens on a port:

```bash
claude mcp add verba -- node /path/to/verba/packages/mcp/dist/cli.js
```

### HTTP (127.0.0.1 only)

```bash
just mcp-http             # = node packages/mcp/dist/cli.js --http --port 7311
claude mcp add --transport http verba http://127.0.0.1:7311/mcp \
  --header "Authorization: Bearer $(cat ~/.config/verba/mcp-token)"
```

The server binds to `127.0.0.1` only, rejects foreign `Host`/`Origin` headers
(DNS rebinding) and requires the bearer token. The token is created on first
start in `~/.config/verba/mcp-token` (mode 0600); `verba-mcp rotate-token`
replaces it, and a running server (also the one the app started) refuses the
old token from its next request on. Note that `claude mcp add --header` stores the token in plain text
in `~/.claude.json` — acceptable for a local, rotatable token, not for API keys.

### Started by the macOS app

With `mcp.autoStart: true` in `~/.config/verba/config.json` the macOS app
starts `verba-mcp --http` itself when it launches and stops it when it quits.
Connect with the HTTP command above (same port and token). The app hands the
API keys from its Keychain to the server over a pipe, so no keys in the
environment are needed. It reads them once at launch; a signed build shows no
Keychain dialog for this, an unsigned (ad-hoc) build may ask once per key at
launch, because macOS forgets its Keychain permission on every rebuild. Requirements and limits
(DMG or built from source):

- The server ships inside the app: `just macos-build` bundles `packages/mcp`
  into `Verba.app/Contents/Resources/verba-mcp/cli.cjs` and copies the build
  machine's Node (`VERBA_MCP_NODE=/path/to/node` picks another one than `node`
  on the `PATH`) to `Contents/MacOS/verba-mcp-node`. That Node must be
  Node 24 or newer and not Node 25 (an odd release line that never becomes
  LTS; from Node 27 on every major becomes LTS). Pre-releases (alpha, rc,
  nightly) are refused too, and only the major version is checked, so keep that
  Node on the latest release of its line. Any other Node stops the build with
  a message, because this process receives the
  API keys and Verba's privacy permissions. It is signed with the app's identity under
  Hardened Runtime with only the JIT entitlement. The app starts exactly these
  two files; the Node installation on the Mac and the checkout no longer
  matter after the build. The former `mcp.nodePath` / `mcp.serverPath` keys are
  ignored (with `mcp.autoStart` on, `mcp.log` says so). At launch the app
  checks the bundled Node again with the same rule, so an app built earlier
  with an older Node does not start the server and says so in `mcp.log`;
  rebuild it with a suitable Node.
- `just macos-dev` runs the app without a bundle, so `mcp.autoStart` does
  nothing there; start the server with `just mcp-http` instead.
- Keys changed in the app take effect for the server after an app restart.
- If the port is taken, the app retries 5 times, 2 s apart (after "Verba neu
  starten" the old instance's server needs a moment to free it); if a
  standalone `verba-mcp --http` holds it, the app then gives up and does not
  start a second one. Diagnostics: `~/Library/Logs/ch.talent-factory.verba/mcp.log`.
- The bundled `node` and `cli.cjs` receive the API keys and run with Verba's
  privacy permissions (microphone, Accessibility, Input Monitoring). A signed
  build's code seal covers both, so a change is detectable with
  `codesign --verify --deep --strict /Applications/Verba.app`; the app does not
  check the seal itself before it starts the server. It starts the files only
  if each is owned by you or root and neither it nor any parent folder is
  writable by other users (the `wheel` and `admin` groups excepted); otherwise `mcp.log`
  names the offending path. A program running as you that can write into
  `Verba.app` remains out of reach of these checks.

## Examples

The tool calls behind each flow were run against the server the macOS app
starts, with short test recordings; the prompts show how you might ask an agent
for them. The results are abridged.

!!! note "The server does not record"
    `verba-mcp` only transcribes **audio files that already exist**. It has no
    microphone access of its own. To dictate live into Claude Code or any other
    agent, use the macOS app (hotkey or push-to-talk): it pastes the cleaned
    text into the window you started in.

### Quick start with the macOS app

1. Merge an `mcp` object into the top-level object of
   `~/.config/verba/config.json` (if the file does not exist yet, create it
   with just this content):

    ```json
    {
      "mcp": {
        "autoStart": true
      }
    }
    ```

    Add `"exposeHistory": true` next to `"autoStart"` only if the agent may
    read your past dictations (see [History](#history-opt-in)).

2. Restart Verba (tray menu → "Quit Verba" / "Verba beenden", then open it
   again). The server now listens on `127.0.0.1:7311`; `mcp.log` shows
   `verba-mcp started on 127.0.0.1:7311` (and `history tools enabled` with
   `mcp.exposeHistory`).

3. Register it with Claude Code for all your projects:

    ```bash
    claude mcp add --transport http --scope user verba http://127.0.0.1:7311/mcp \
      --header "Authorization: Bearer $(cat ~/.config/verba/mcp-token)"
    ```

4. Check it: `claude mcp list` shows
   `verba: http://127.0.0.1:7311/mcp (HTTP) - ✔ Connected`; inside Claude Code,
   `/mcp` lists `verba` with its tools (`verba_list_history` and
   `verba_search_history` only with `mcp.exposeHistory: true`).

### Voice memo to ticket

Record the bug report with any recorder and save it, e.g. as
`~/Desktop/bug-report.wav`.

> Transcribe ~/Desktop/bug-report.wav with Verba and create a ticket from it.

The agent calls `verba_transcribe` with `path` (and a `template` if you name
one; otherwise the active template from `config.json`). The cleanup removes
filler words and applies your own corrections:

```text
rawTranscript: Bitte ein Ticket anlegen. Der Export als CSV bricht bei leeren
               Feldern ab. Nein, warte, bei Feldern mit Semikolon Priorität hoch.
text:          Bitte ein Ticket anlegen. Der Export als CSV bricht bei Feldern
               mit Semikolon ab. Priorität hoch.
```

The agent then writes the ticket from `text` with its own tools.

### Summarise a meeting recording

> Transcribe ~/Desktop/sync.wav with Verba, template Markdown, language multi,
> and list the decisions and owners.

`language: "multi"` lets Deepgram detect the language, also several in one
recording; `template: "Markdown"`
structures the text before the agent summarises it:

```text
rawTranscript: Quicksync. We decided to ship the release on Friday. Anna owns
               the changelog.
text:          # Quicksync

               We decided to ship the release on Friday. Anna owns the changelog.
```

- **Cost:** each call bills your Deepgram key per audio minute (Nova-3
  pre-recorded, about $0.0043/min as of 2026-03) plus the Claude cleanup
  tokens (none with `cleanup.provider: "local"`). A one-hour meeting costs roughly $0.26 for the transcription alone.
- **File size:** files over 100 MB are refused (`audio file too large (max 100 MB)`).
  One hour of WAV is larger than that even at 16 kHz mono (about 115 MB), so
  save long recordings as `.m4a`, `.mp3` or `.ogg`.
  The server does not track costs.
- **Mixed languages:** with `multi`, a recording that switches languages
  (e.g. English, then German) keeps both parts in `rawTranscript`, and
  `detectedLanguage` names the language with the most words. For this Verba pins Deepgram's earlier
  10-language multilingual model (`version=2026-01-27.9107`: `en`, `es`, `fr`, `de`, `hi`, `ru`, `pt`, `ja`, `it`, `nl`), because the
  newer 55-language model dropped one part in tests. For a language outside
  those 10, pass it as a fixed `language` (e.g. `"pl"`). The cleanup may
  still turn a mixed text into one language, depending on the template
  (`Freitext` translated it in a test, `Markdown` kept both); use
  `rawTranscript` or `cleanup: false` when the exact wording matters. A fixed
  `language` such as `en` transcribes only that language.

### Raw transcript without cleanup

> Transcribe ~/Desktop/note.wav with Verba, without cleanup.

With `cleanup: false` no text goes to Claude (no Anthropic cost); `text` equals
`rawTranscript` and `cleaned` is `false`. Useful when the agent should work on
the exact wording, or for a quote.

### Use the project glossary

> Read the Verba glossary for this project, then transcribe ~/Desktop/review.wav
> with projectRoot set to this repository, template Code Comment.

`verba_get_glossary` with `projectRoot` returns `global` (from `config.json`)
and `project` (from the repository's `.verba-glossary.json`). Passing the same
`projectRoot` to `verba_transcribe` sends those terms to Deepgram and the
cleanup. In the test, the same recording came back as:

```text
without projectRoot, raw: Der Fehler liegt in Apply Glossery im Cleanup Service.
                          Bitte mit Deepgram Nova 3 testen.
with projectRoot, raw:    Der Fehler liegt in applyGlossary im CleanupService.
                          Bitte mit DeepCram Nova 3 testen.
with projectRoot, text:   // Error in applyGlossary in CleanupService. Test with
                          Deepgram Nova-3.        (template "Code Comment")
```

Deepgram only gets the first terms that fit its limit: here 32 of 204
(`mcp.log`: `Glossary truncated: 32/204 terms sent as keyterms`). `warnings` now
says so too: `only the first 32 of 204 glossary terms were sent`, in the order of
`merged` from `verba_get_glossary` with the same `projectRoot`, so an agent can
look up which terms were left out. This test ran
while project terms still came before global ones, so the global term
"Deepgram" was left out and misheard ("DeepCram"); the cleanup, which sees the
whole glossary, fixed it, but with `cleanup: false` or the local cleanup the
error stayed. Since VERBA-75 global terms go before project terms, so a large
generated `.verba-glossary.json` no longer pushes them out; the project terms
at the end are dropped instead. Mark the project terms that must survive with
`"important": true` ([important terms](concepts/glossary.md#important-terms));
they are sent first.

### Create a project glossary

> Create a Verba glossary for this repository.

The agent calls `verba_suggest_glossary` with `projectRoot`, picks at most
`free` of the `candidates`, writes them to `.verba-glossary.json` behind the
existing entries and calls `verba_get_glossary` to check that
`projectTermsSent` equals the number of project terms:

```text
candidates: ["Verba", "CleanupService", "Deepgram", "truncateKeyterms", …]
existing:   0
limit:      40
free:       40
```

`limit` is lower than 40 when the terms are long or your global glossary uses
up much of Deepgram's budget ([how the limit works](concepts/glossary.md#adaptive-dictionary-generator)).
The scan reads only files inside the project: files ignored by Git, links that
lead outside, files that look like they hold secrets and files over 512 KB are
left out. If `projectRoot` is not a Git repository, the server walks the
directory instead and skips hidden and build directories; it does the same, with
a warning, if Git cannot list the files. It stops after 5000
source files or 10 seconds of reading and says so in `warnings`.

### Find an earlier dictation

Needs `mcp.exposeHistory: true` (and an app restart after setting it).

> Search my Verba history for "Semikolon" and show me the cleaned text.

The agent calls `verba_search_history` (`query`, taken literally) and gets
`entries` with `createdAt`, `rawTranscript`, `cleanedText`, `templateName`,
`targetAppName` and `delivery`; an empty match is `{"entries": []}`.
`verba_list_history` (`limit`, `offset`) returns the newest dictations the
same way.

### Troubleshooting

| Symptom | Cause and fix |
|---------|---------------|
| `claude mcp list` shows `✘ Failed to connect — Server rejected the configured Authorization header (HTTP 401)` | The token in Claude Code's config is not the one in `~/.config/verba/mcp-token` (e.g. after `verba-mcp rotate-token`). Register the server again: `claude mcp remove verba --scope user`, then the `claude mcp add` command from the quick start. Adding a name that already exists fails with `MCP server verba already exists`. |
| No server on port 7311 | Look at `~/Library/Logs/ch.talent-factory.verba/mcp.log`. Without a `verba-mcp started on …` line after the last launch, check `mcp.autoStart` in `config.json` and restart the app; a line containing `verba-mcp not started` names the reason (bundle incomplete, Node version, file permissions). |
| Port already in use | A standalone server stops with `port 7311 on 127.0.0.1 is already in use (is another verba-mcp running?)` (exit code 3). The app retries 5 times, 2 s apart, then logs `port 7311 is still in use after 5 retries (is a standalone verba-mcp running?); not restarting`. Stop the other process (`lsof -nP -iTCP:7311 -sTCP:LISTEN` shows it) and restart the app, or set another `mcp.port` and register that URL. |
| History tools missing in `/mcp` | `mcp.exposeHistory` is read at server start: set it and restart the app. `mcp.log` then shows `history tools enabled`. |

## API keys

The server only ever **reads** keys; it never stores or deletes them (core
deletes a stored key on a 401 — the server ignores that, so it can never remove
your app's Keychain entry). Sources:

1. Environment: `VERBA_DEEPGRAM_API_KEY` / `DEEPGRAM_API_KEY` and
   `VERBA_ANTHROPIC_API_KEY` / `ANTHROPIC_API_KEY` (inherited from the shell
   that started Claude Code).
2. Opt-in: `--keychain` (or `VERBA_MCP_KEYCHAIN=1`) also reads the macOS
   app's Keychain entries via `/usr/bin/security`. macOS may show an access
   dialog for this; allowing "Always" grants every caller of `security` access,
   so prefer "Allow" or the app-started mode. A key read once stays in the
   server's memory until it exits, so "Allow" is asked at most once per key
   and server start (a denied dialog is asked again on the next call). The
   keys are read before the transcription and cleanup timeouts start, so
   taking your time with the dialog does not time out the call.
3. App-started mode: keys come from the app over stdin only.

!!! warning "Do not put keys into `.mcp.json`"
    `claude mcp add -e KEY=…` writes the key in plain text into `~/.claude.json`,
    or into a project's `.mcp.json` that can end up in Git. Export the keys in
    your shell instead, or use the app-started mode.

Keys are never written to tool output or logs on purpose; in addition, tool
output and everything the server writes to stderr (in the app-started mode:
`mcp.log`) is scrubbed of any key value the server has read.

## History (opt-in)

The history tools exist only with `mcp.exposeHistory: true` in
`config.json`, because they hand your past dictations to a cloud agent. The
setting is read when the server starts: restart `verba-mcp` (or the macOS app
in the app-started mode) after changing it; all other settings apply on the
next tool call. They
read the macOS app's database read-only through its documented view
`history_v1` ([storage format](macos/history-schema.md)) with
`/usr/bin/sqlite3 -readonly -safe`, one short process per call (`-safe` is
dropped on a sqlite3 older than 3.37, which does not know it). The VS Code
history (stored in VS Code's `globalState`) is not available.

## Configuration keys

| Key | Default | Meaning |
|-----|---------|---------|
| `mcp.exposeHistory` | `false` | Register the history tools. |
| `mcp.port` | `7311` | HTTP port when no `--port` is given (also used by the app). |
| `mcp.autoStart` | `false` | macOS app starts its bundled `verba-mcp --http` (`mcp.nodePath` / `mcp.serverPath` are no longer read). |

Glossary, templates, expansions and languages come from the same
`config.json` keys as the macOS app ([configuration](macos/configuration.md)).
The VS Code `verba.glossary` setting is not read.

## Logging

In stdio mode stdout is the protocol channel; everything else, including
core's log lines with transcript excerpts, goes to stderr, which MCP clients
may store in their own log files.

In the app-started mode stderr goes to
`~/Library/Logs/ch.talent-factory.verba/mcp.log` (mode 0600). It can hold
transcript excerpts; the app empties it at launch once it is larger than 1 MB.
Clearing the dictation history does not touch it: delete the file yourself if
you want those excerpts gone.
