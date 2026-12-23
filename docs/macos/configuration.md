# Configuration

The macOS app reads its settings from a single JSON file:

```
~/.config/verba/config.json
```

This follows the XDG convention: if `$XDG_CONFIG_HOME` is set, Verba uses `$XDG_CONFIG_HOME/verba/config.json` instead. If the file doesn't exist, Verba behaves as if it were `{}` and falls back to defaults for everything.

You can open it directly from the tray menu (**Konfiguration öffnen…**), which creates the file first if it's missing (an existing file is never touched). After editing it by hand, use **Konfiguration neu laden** to apply the changes without restarting the app.

!!! info "How tray changes are written"
    A tray setting rewrites the file with only that key changed, as pretty-printed JSON (comments and key order from hand edits are not kept). An empty file counts as `{}`. The write is atomic: a temp file in the same folder is written, flushed to disk and renamed over `config.json`, keeping its permission bits (mode; owner, ACLs and Finder tags are not carried over), so a crash or a full disk never leaves a half-written file. If `config.json` is a symlink (e.g. into a dotfiles repo, also relative or chained links), the final target is updated and the link stays.

    Verba **does not write the file at all** if it is not valid JSON, its top level is not an object, it cannot be read, it has no write permission bit at all (e.g. `chmod 444`), or it is a symlink to a missing file. The setting is then not saved, and the tray menu starts with an entry naming the file and the reason, e.g. "⚠ ~/.config/verba/config.json: ungültiges JSON – Tray-Änderungen werden nicht gespeichert (öffnen…)". Other reasons read "kein JSON-Objekt", "nicht lesbar", "schreibgeschützt", "Symlink-Ziel fehlt", or "Schreiben fehlgeschlagen" when the file was fine but writing failed (folder not writable, disk full). Clicking the entry opens the file; if it cannot be opened, a notification says why and the Finder shows it. The entry is re-checked every few seconds, so it appears or disappears by itself when you break or fix the file in an editor; a "Schreiben fehlgeschlagen" entry stays until a tray change succeeds or you choose **Konfiguration neu laden**. A notification is sent too, but macOS shows it only if notifications for Verba are allowed. While the file is invalid or unreadable, the app runs on defaults and the checkmarks show defaults.

!!! warning "Bare top-level keys — no `verba.` prefix"
    Unlike the VS Code extension's `settings.json` (which namespaces everything under `verba.*`, e.g. `verba.glossary`), the macOS config file uses **bare top-level keys**: `glossary`, not `verba.glossary`. A VS Code–style key here is simply ignored — the corresponding default is used instead, silently.

## API Keys

Your Deepgram and Anthropic API keys are **not** stored in `config.json`. They live in the macOS **Keychain** (never in plaintext), and Verba resolves them in this order: **environment variable → Keychain → GUI prompt**.

For the bundled `Verba.app`, store them in the Keychain: launch the app and dictate once — when no key is found, Verba prompts for the Deepgram key (transcription) and then the Anthropic key (cleanup), and saves each to the Keychain. This persists across restarts and is the recommended, secure path.

To check, replace or delete a stored key later, use the tray entry **API-Keys verwalten…** — see [API keys](usage.md#api-keys).

!!! warning "`Verba.app` does not read `~/.zshrc`"
    A `.app` launched from Finder / Spotlight / Dock is started by `launchd`, not a shell, so it never sources `~/.zshrc` (or `~/.zprofile`). Environment-variable keys — `VERBA_ANTHROPIC_API_KEY` / `ANTHROPIC_API_KEY` and `VERBA_DEEPGRAM_API_KEY` / `DEEPGRAM_API_KEY` — therefore only resolve when Verba is launched **from a terminal** (e.g. `just macos-dev`). This is standard macOS behaviour, not a Verba bug — so a `.app` that "ignores" your shell keys is expected; use the Keychain instead.

    If you really do want env vars for the GUI app, set them in the `launchd` session and fully relaunch Verba:

    ```bash
    launchctl setenv ANTHROPIC_API_KEY "sk-ant-…"
    launchctl setenv DEEPGRAM_API_KEY  "…"
    ```

    Caveats: this is **not persistent** across reboot/logout (you would need a LaunchAgent to re-run it at login) and is **less secure** than the Keychain. Prefer the Keychain prompt above.

## Schema

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| `language` | String | `"auto"` | Main language of the dictation for the cleanup (Claude or local): a hint, not a translation — sentences spoken in another language stay in that language (VERBA-77). `auto` uses the language the transcriber detected (no hint when a recording mixes languages). For a fixed output language, set `outputLanguage` on the template. |
| `transcription.language` | String | `"multi"` | Language passed to Deepgram for transcription (`"multi"` for multilingual code-switching, or a specific code like `"de"`, which uses the current model). For single dictation `"multi"` is pinned to Deepgram's 10-language version `2026-01-27.9107` (`en`, `es`, `fr`, `de`, `hi`, `ru`, `pt`, `ja`, `it`, `nl`), because the newer 55-language model dropped a part of mixed recordings; for a language outside these 10, set its code. Continuous dictation is not pinned. |
| `transcription.provider` | String | `"deepgram"` | Transcription provider: `"deepgram"` (cloud, Deepgram Nova-3) or `"local"` (whisper.cpp inside the app, offline — see [Offline transcription](usage.md#offline-transcription-whispercpp)). Any other value — also an empty string, `null`, or a `transcription` that is no object such as `"transcription": "local"` — blocks the dictation with a message, and nothing is sent; only a missing key means `"deepgram"`. Tray: **Provider**. Read per dictation. |
| `transcription.contextHints` | Boolean | `false` | Context hints (opt-in since VERBA-73): when a dictation starts in a configured editor (`editorApps`) or terminal (`terminalApps`), Verba collects code identifiers (`camelCase`, `PascalCase`, `snake_case`, `SCREAMING_CASE`) from the focused window — and, in a herdr agent pane, names declared in the pane repo's working set — and passes up to 40 of them to Deepgram (or whisper.cpp) after the `glossary`, for that recording only. Windows showing a secret-looking file (`.env`, key files, `credentials`) are skipped. See [Context hints](usage.md#context-hints-identifiers-from-the-screen). Only `true` switches them on; a missing key, `false`, any other value, the flat key `"transcription.contextHints"` and a malformed `config.json` leave them off. Read per dictation. macOS only. |
| `transcription.localModel` | String | `"base"` | Whisper model for `"local"`: `"tiny"`, `"base"`, `"small"`, `"medium"` or `"large-v3-turbo"` (same names and default as the VS Code extension). Downloaded from the tray (**Lokales Modell**) into `~/Library/Application Support/ch.talent-factory.verba/models/`. An unknown name fails the dictation with a message. |
| `cleanup.provider` | String | `"claude"` | Cleanup provider: `"claude"` (Claude Haiku via your Anthropic key) or `"local"` (Ollama on `127.0.0.1:11434`, simplified — see [Local cleanup](usage.md#local-cleanup-ollama)). Any other value — also an empty string, a number, `null`, or a `cleanup` that is no object such as `"cleanup": "local"` — skips the cleanup (raw transcript, nothing sent) and the tray entry reads **Bereinigung: ⚠ ungültig in config.json**; only a missing key means `"claude"`. Tray: **Bereinigung**. Read per dictation. |
| `cleanup.localModel` | String | `"qwen3:4b-instruct"` | Ollama model for `"local"` (and for the offline fallback); must be pulled with `ollama pull <name>`. A model that is not installed fails the cleanup with a message naming that command (also right when you select the local cleanup). Ollama cloud models (tags ending in `-cloud`) are refused, since they would send the text off the Mac. Only a missing key means the default; an invalid value (not a non-empty string) is kept as written, so the error names it. |
| `cleanup.selectionContext` | Boolean | `false` | Selected text as context (opt-in): the text selected in the app in front when a dictation starts goes to the cleanup (Claude, or the local model), and the result replaces it. Required for *Transform Selection*. See [Working on selected text](usage.md#working-on-selected-text). Only `true` switches it on; a missing key, any other value, the flat key `"cleanup.selectionContext"` and a malformed `config.json` leave it off. Read per dictation. macOS only (VS Code always does this). |
| `cleanup.selectionCopyFallback` | Boolean | `false` | Copy the selected text with ⌘C where the app does not report it (Sublime Text, VS Code, Cursor), then put the clipboard back (opt-in, needs `cleanup.selectionContext: true`). Only for a template that works on the selection. Clipboard managers see the copied text. See [Apps that do not report their selection](usage.md#apps-that-do-not-report-their-selection). Only `true` switches it on, as above. macOS only. |
| `glossary` | (String \| `{term, important}`)[] | `[]` | Terms preserved during transcription (Deepgram or local whisper.cpp) and cleanup (Claude or local). An entry is a string or `{ "term": "…", "important": true }`; important terms are listed first, so they are kept when the list exceeds Deepgram's keyterm budget — see [Important terms](../concepts/glossary.md#important-terms). Invalid or blank entries are dropped. A `.verba-glossary.json` in the repository you dictate into is merged in for that dictation — see [Project glossary](usage.md#project-glossary). |
| `expansions` | `{abbreviation, expansion}[]` | `[]` | Text abbreviations expanded during post-processing (Claude or local). Malformed entries are dropped individually, as are entries that break the [rules for expansions](../concepts/glossary.md#rules-for-expansions). |
| `templates` | Template[] | 9 bundled defaults | Post-processing templates — see [Templates](#templates) below. |
| `activeTemplate` | String | first template's name | Name of the currently active template (set via the tray's **Vorlage** submenu). With `autoSelectTemplate` it is the fallback. |
| `autoSelectTemplate` | Boolean | `true` | Choose the template by the target of the dictation: agent pane, file type in an editor (`fileTypes`), mail app — see [Automatic template choice](usage.md#automatic-template-choice). `false` always uses `activeTemplate`, also in agent panes. Any value other than `true`/`false`, or an unreadable `config.json`, switches it **off**. Read per dictation. macOS counterpart of VS Code's `verba.autoSelectTemplate`. |
| `audioDevice` | String | `""` (system default) | Input device name as macOS shows it (e.g. `"MacBook Pro Microphone"`, the same name the VS Code extension's microphone picker writes); empty/blank uses the system default microphone. Matched exactly (after trimming). If the device is not connected, Verba records from the system default and shows a notification once. Read at the start of every recording, single and continuous. Tray: **Mikrofon**. |
| `activation.mode` | String | `"push-to-talk"` | How right ⌘ / right ⌥ start a dictation: `"push-to-talk"` (hold), `"toggle"` (tap to start, tap to stop) or `"both"` (hold = push-to-talk, short tap = toggle). Any other value falls back to `"push-to-talk"`. Tray: **Aktivierung**. See [Usage](usage.md#push-to-talk-and-toggle-right-right). |
| `activation.holdThresholdMs` | Number | `200` | How long a key must be held before push-to-talk records (and the longest press that still counts as a tap in `"both"` mode). Read at startup. |
| `shortcuts.openMenu` | String \| null | `"Ctrl+Alt+M"` | Keyboard shortcut that opens the tray menu (as a click on the menu-bar icon). Either a **classic shortcut**: modifiers including Control, or Option and Command together, plus one key (`A`–`Z`, `0`–`9`, `F1`–`F24`, `Space`), e.g. `"Ctrl+Alt+M"` or `"Cmd+Alt+M"` (`"Cmd+V"` or `"Alt+M"` would take over pasting or typing in every app) — or **two or more modifiers only** (`Ctrl`/`Control`/`⌃`, `Alt`/`Option`/`⌥`, `Cmd`/`Command`/`⌘`, `Shift`/`⇧`, joined with `+`; `"⌃⌥⌘"` also works), which opens on a clean release, see [Usage](usage.md#the-tray-menu). `null` or `""` switches it off. An invalid value (a single modifier, `Ctrl+Alt` or `Ctrl+Alt+D` — the dictation hotkey —, `Cmd+…` / `Alt+…` alone, an unknown token) shows a warning and uses the default. Applied live. macOS only. |
| `shortcuts.pasteLast` | String \| null | `"Ctrl+Alt+V"` | Keyboard shortcut that pastes the last dictation again (the newest history entry) into the frontmost app, see [Usage](usage.md#pasting-the-last-dictation-again). A **classic shortcut** only, with the same rules as `shortcuts.openMenu` (modifiers including Control, or Option and Command together, plus one key); modifier-only combinations are not supported here. `null` or `""` switches it off. An invalid value, the accelerator of `shortcuts.openMenu` (or, for a modifier-only `openMenu` such as `"⌃⌥⌘"`, exactly those modifiers plus a key), or a dictation hotkey (`Ctrl+Alt+D`, `Ctrl+Alt+Shift+D`) shows a warning and uses the default; if `shortcuts.openMenu` itself is `Ctrl+Alt+V`, the default is off (and an invalid value switches it off). Applied live. macOS only. |
| `uiLanguage` | String | `"auto"` | Language of the app's own interface — tray menu, tray tooltip, HUD, notifications, history and cost windows, key prompt: `"de"` (German), `"en"` (English) or `"auto"` (follows the macOS system language: German if your first preferred language is German, otherwise English). Any other value counts as `"auto"`. Tray: **Sprache der Oberfläche** / **Interface Language**; a change applies at once. Independent of `language` and `transcription.language`: templates and cleanup output are not affected. macOS only. |
| `history.enabled` | Boolean | `true` | Store finished dictations in the local history (existing entries are kept when off). Any value other than `true`/`false`, a `history` section that is not an object, or flat keys like `"history.enabled"` switch history **off** (and stop pruning). |
| `history.retentionDays` | Number | `90` | Delete history entries older than this many days; `0` keeps them forever. |
| `history.maxEntries` | Number | `5000` | Keep at most this many history entries; the oldest go first. `0` = no limit; values from 1 to 9 or above 100000 are invalid (nothing is pruned). While `config.json` is malformed or unreadable, no new entries are written either. While it is malformed or `history.retentionDays`/`history.maxEntries` holds a non-number, nothing is pruned. |
| `history.saveAudio` | Boolean | `false` | Also keep each recording's audio (opt-in; tray: **Audio in Historie speichern**). Turning it off keeps existing recordings until they expire. |
| `continuous.livePreview` | Boolean | `true` | Show the utterance in progress in the HUD during a continuous dictation (see [usage](usage.md#continuous-dictation)). Read per preview, so a change applies at once. Any value other than `true`/`false`, a `continuous` section that is not an object, flat keys like `"continuous.livePreview"`, or an unreadable `config.json` switch the preview **off**. macOS only. |
| `updates.check` | Boolean | `true` | Ask GitHub once a day whether a newer `macos-v…` release exists and, if so, show **Update verfügbar: x.y.z – herunterladen…** in the tray menu (opens the release page; nothing is downloaded or installed). The request carries no user data. Read at every check. macOS only. |
| `mcp.autoStart` | Boolean | `false` | Start the MCP server bundled in `Verba.app` (`verba-mcp --http`) with the app; see [MCP Server](../mcp-server.md). The former `mcp.nodePath` / `mcp.serverPath` keys are ignored. |
| `mcp.port` | Number | `7311` | Port of the MCP server on `127.0.0.1`. |
| `mcp.exposeHistory` | Boolean | `false` | Offer the history tools to MCP clients (opt-in). |

Every key is optional and independently defaulted — a malformed or missing value never crashes the app, it just falls back (see `resolveConfig` in `packages/core/src/config.ts`, shared with the VS Code extension).

## Templates

Each entry in `templates` has this shape:

```ts
{
  name: string;          // required, non-empty
  prompt: string;        // required
  icon?: string;         // optional emoji, shown in the tray "Vorlage" submenu
  contextAware?: boolean; // VS Code–only, inert on macOS
  fileTypes?: string[];   // file types this template is chosen for, e.g. ["java", "kotlin"]
}
```

`fileTypes` holds VS Code language IDs (`java`, `kotlin`, `markdown`, `typescript`, …), shared with the VS Code extension; Verba maps the open file's extension to them (`.kt` → `kotlin`). A plain extension (`proto`) works too. See [Automatic template choice](usage.md#automatic-template-choice). `contextAware` exists because `Template` is a shared type used by both hosts: it triggers a codebase search before the VS Code extension calls Claude; you can include it or leave it out.

!!! warning "All-or-nothing"
    `templates` is validated as a whole: if it's present, non-empty, and *every* entry has at least a non-empty `name` and a `prompt`, your array **replaces** the 9 bundled defaults entirely. If it's absent, empty, or even a single entry is invalid, Verba falls back to all 9 bundled defaults — nothing is merged. If you want to keep any of the built-in templates alongside your own, copy them into your `templates` array explicitly.

The 9 bundled defaults are: **Freitext**, **Commit Message**, **JavaDoc**, **Markdown**, **E-Mail**, **Code Comment**, **Explain Code**, **Claude Code Prompt**, and **Transform Selection** (see [Templates](../concepts/templates.md) for what each does).

## Full Example

```json
{
  "language": "de",
  "transcription": {
    "language": "multi",
    "provider": "deepgram",
    "localModel": "base",
    "contextHints": true
  },
  "glossary": [{ "term": "Verba", "important": true }, "Kubernetes", "PostgreSQL"],
  "expansions": [
    { "abbreviation": "brb", "expansion": "be right back" },
    { "abbreviation": "asap", "expansion": "as soon as possible" }
  ],
  "templates": [
    {
      "name": "Freitext",
      "icon": "✏️",
      "prompt": "Clean up the transcript: remove filler words, smooth broken or repeated sentence starts, fix obvious transcription errors. Keep the original language and meaning exactly. Return only the cleaned text without explanation."
    },
    {
      "name": "E-Mail",
      "icon": "📧",
      "prompt": "Convert this transcript into a professional email with appropriate greeting and closing. Maintain the original language and intended tone (formal or informal). Return only the email text without explanation."
    },
    {
      "name": "Standup Notes",
      "icon": "🗒️",
      "prompt": "Convert this transcript into concise standup notes with three sections: Yesterday, Today, Blockers. Keep the original language. Return only the notes without explanation."
    }
  ],
  "activeTemplate": "Freitext",
  "audioDevice": ""
}
```

This example keeps two of the bundled defaults (**Freitext**, **E-Mail** — copied in explicitly, per the all-or-nothing rule) and adds one custom template (**Standup Notes**); the other 7 defaults are dropped for this config.

## Next Steps

- [Templates](../concepts/templates.md) — what each bundled template does
- [Usage](usage.md) — how tray-menu changes are written back to this file
