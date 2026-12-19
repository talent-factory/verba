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
| `verba_transcribe` | Transcribes an audio file with Deepgram Nova-3 and cleans it up with Claude using a Verba template. Input: `path` (absolute; `.wav`, `.mp3`, `.m4a`, `.mp4`, `.ogg`, `.opus`, `.flac`, `.webm`; max 100 MB; the timeout grows with the file size, and a timed-out Deepgram request cannot be cancelled, so it may still be billed), optional `template`, `cleanup` (`false` = raw transcript), `language`, `projectRoot` (adds that project's `.verba-glossary.json`). Returns `text`, `rawTranscript`, `cleaned`, `template`, `detectedLanguage`, `warnings`. |
| `verba_list_templates` | Lists the templates from `~/.config/verba/config.json` (or the bundled defaults) and the active one. |
| `verba_get_glossary` | Global terms from `config.json` plus the project terms from `.verba-glossary.json` in `projectRoot`, merged (project first). |
| `verba_list_history` | *Opt-in, macOS.* Recent dictations from the macOS app's history, newest first (`limit` ≤ 100, `offset`). |
| `verba_search_history` | *Opt-in, macOS.* Full-text search over raw and cleaned text (substring match, taken literally). If the system `sqlite3` cannot read the app's full-text index (macOS before 14 ships sqlite3 < 3.42), it searches without the index and says so in `notice`. |

`verba_transcribe` uses your own API keys, so Deepgram and Anthropic charge
you for each call; there is no cost tracking in the server. If the cleanup
fails or times out (30 s), the raw transcript comes back with a warning. With
`transcription.provider: "local"` the tool refuses instead of silently using
the cloud.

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
environment are needed and no Keychain dialog appears. Requirements and limits
(the app is build-from-source):

- Node ≥ 20 and a compiled `packages/mcp` in the checkout the app was built
  from (`just macos-dev` / `just macos-build` compile it and remember the
  `node` path). After moving the repo or changing the Node install, set
  `mcp.nodePath` / `mcp.serverPath` or rebuild.
- Keys changed in the app take effect for the server after an app restart.
- If the port is taken (e.g. a standalone `verba-mcp --http`), the app does not
  start a second one. Diagnostics: `~/Library/Logs/ch.talent-factory.verba/mcp.log`.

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
   so prefer "Allow" or the app-started mode.
3. App-started mode: keys come from the app over stdin only.

!!! warning "Do not put keys into `.mcp.json`"
    `claude mcp add -e KEY=…` writes the key in plain text into `~/.claude.json`,
    or into a project's `.mcp.json` that can end up in Git. Export the keys in
    your shell instead, or use the app-started mode.

Keys never appear in tool output or logs; tool output is additionally scrubbed
of any key value the server has read.

## History (opt-in)

The history tools exist only with `mcp.exposeHistory: true` in
`config.json`, because they hand your past dictations to a cloud agent. The
setting is read when the server starts: restart `verba-mcp` (or the macOS app
in the app-started mode) after changing it; all other settings apply on the
next tool call. They
read the macOS app's database read-only through its documented view
`history_v1` ([storage format](macos/history-schema.md)) with
`/usr/bin/sqlite3 -readonly -safe`, one short process per call. The VS Code
history (stored in VS Code's `globalState`) is not available.

## Configuration keys

| Key | Default | Meaning |
|-----|---------|---------|
| `mcp.exposeHistory` | `false` | Register the history tools. |
| `mcp.port` | `7311` | HTTP port when no `--port` is given (also used by the app). |
| `mcp.autoStart` | `false` | macOS app starts `verba-mcp --http`. |
| `mcp.nodePath` | – | macOS app: absolute path of `node` (else the build-time path, then `/opt/homebrew/bin/node`, `/usr/local/bin/node`). |
| `mcp.serverPath` | – | macOS app: absolute path of `packages/mcp/dist/cli.js`. |

Glossary, templates, expansions and languages come from the same
`config.json` keys as the macOS app ([configuration](macos/configuration.md)).
The VS Code `verba.glossary` setting is not read.

## Logging

In stdio mode stdout is the protocol channel; everything else, including
core's log lines with transcript excerpts, goes to stderr, which MCP clients
may store in their own log files.
