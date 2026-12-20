# Verba — Developer-Grade Voice Dictation, Everywhere You Type

## Project

Verba is a voice-dictation product with **two surfaces on a shared `@verba/core`**:
the VS Code extension (shipped flagship, Marketplace) and the native macOS app
(`apps/macos`, Tauri, version 1.0.0, installed by building from source). Both surfaces
record audio, transcribe it with Deepgram Nova-3, and refine the transcript
with the Claude API.

**Positioning:** Verba — developer-grade voice dictation, everywhere you type.
**Repository:** git@github.com:talent-factory/verba.git
**Linear Project:** https://linear.app/talent-factory/project/verba-the-developers-dictation-extension-8227f12a5e2c/

## Tech Stack

- **Language:** TypeScript (both hosts) + Rust (macOS native backend)
- **Monorepo:** npm workspaces (`packages/*`, `apps/*`) — `packages/core` (`@verba/core`, platform-agnostic dictation logic), repo root (VS Code extension), `apps/macos` (Tauri macOS app, 1.0.0). See "Monorepo Layout" below.
- **VS Code host platform:** VS Code Extension API (Electron/Node.js)
- **macOS host platform:** Tauri v2 (Rust backend + WebView frontend)
- **Transcription:** Deepgram Nova-3 pre-recorded API — `@deepgram/sdk` npm package on VS Code; a native Rust REST call on macOS, because `@deepgram/sdk` cannot run inside Tauri's WebView (see Conventions/Architecture)
- **Post-Processing:** Anthropic Claude API (`@anthropic-ai/sdk` npm package) via `@verba/core`'s `CleanupService`, shared by both hosts
- **Continuous Transcription:** Deepgram Nova-3 WebSocket streaming (`@deepgram/sdk` npm package, VS Code only)
- **API Keys:** Bring-Your-Own-Key — `vscode.SecretStorage` (VS Code) / OS Keychain via the `keyring` crate (macOS)

## USPs

1. **Native Integration — In the Editor and Across the OS** - Deep VS Code integration (cursor position, active editor, file context) *and*, on macOS, a system-wide menu-bar app that pastes cleaned dictation into any frontmost application via a global hotkey.
2. **Developer-Specific Prompt Templates** - Commit messages, JavaDoc, code comments, Markdown, emails. Configurable via `settings.json` (VS Code) or `~/.config/verba/config.json` (macOS).
3. **Bring-Your-Own-Key** - Own Deepgram + Anthropic keys (+ OpenAI for embeddings on VS Code). No subscription costs, full data control.

## Implementation Phases (Linear Issues)

All phases are sub-issues of TF-243 (project overview). All core phases are completed.

### Completed

- **TF-244: Extension Scaffold** - Done. Command `dictation.start` with keyboard shortcut, extension base structure.
- **TF-245: Microphone Recording** - Done. ffmpeg child process for audio recording, status bar feedback, cross-platform (macOS/Linux/Windows).
- **TF-246: Transcription API** - Done. Originally OpenAI Whisper, migrated to Deepgram Nova-3 pre-recorded API (TF-272). API key via SecretStorage.
- **TF-247: Claude Post-Processing** - Done. Anthropic Claude integration, filler word removal, pipeline architecture.
- **TF-248: Configurable Prompt Templates** - Done. Quick Pick menu, 8 default templates (incl. 3 context-aware: Code Comment, Explain Code, Claude Code Prompt), freely extensible via `settings.json`.
- **TF-249: Market Analysis** - Done. Competitive analysis (Wispr Flow, Superwhisper, Willow Voice, VoiceInk, etc.).
- **TF-250: Terminal Support** - Done. Insert dictation into terminal, `verba.terminal.executeCommand` setting.
- **Cross-Platform Audio Recording** - Done. macOS (AVFoundation), Linux (PulseAudio), Windows (DirectShow) with configurable device selection on all platforms (Quick Pick + `verba.audioDevice` setting). Device listing via avfoundation (macOS), pactl (Linux), dshow (Windows). ffmpeg v7 and v8+ format detection, PowerShell fallback on Windows.
- **Streaming Post-Processing** - Done. `processStreaming()` with real-time progress display in the status bar (character counter), AbortController support for cancellation, robust error handling (401/429).
- **Course Correction** - Done. Detection and removal of self-corrections in dictation ("no wait, actually X" → only X). Shared `COURSE_CORRECTION_INSTRUCTION` in default cleanup and template framing.
- **Voice Commands** - Done. Voice-driven formatting commands ("New paragraph", "Period", "Bullet point") via prompt engineering. Language-independent, always active. Shared `VOICE_COMMANDS_INSTRUCTION` in default cleanup and template framing.
- **Glossary/Dictionary** - Done. Protected terms during transcription (Deepgram `keywords` parameter) and cleanup (Claude prompt instruction). Global terms via `verba.glossary` setting, project-specific via `.verba-glossary.json`. `setGlossary()` on CleanupService, `glossary` parameter on TranscriptionService.
- **TF-257: Offline Transcription** - Done. Local transcription via whisper.cpp CLI as alternative to cloud API. Strategy pattern on `TranscriptionService` with `setProvider('deepgram'|'local')`. Model download via `dictation.downloadModel` command (Hugging Face). Settings: `verba.transcription.provider`, `verba.transcription.localModel`. macOS support (Linux/Windows planned).
- **TF-263: Adaptive Personal Dictionary** - Done. Workspace scanning for project-specific glossary terms (metadata files, source symbols, doc headings/bold terms). Review via Multi-Select Quick Pick, merge into `.verba-glossary.json`. TypeScript, Java, Python support.
- **TF-265: Multi-Cursor / Selection-aware Dictation** - Done. Selection replacement (dictated text replaces selected text), multi-cursor insertion (text at all cursor positions), selected text as Claude context (`<selection>` tags). "Transform Selection" default template. Selection captured at recording start.
- **TF-262: Text Expansion / Abbreviations** - Done. User-defined abbreviations expanded during Claude post-processing. Global via `verba.expansions` setting, workspace-specific via `.verba-expansions.json`. `setExpansions()` on CleanupService. Workspace expansions override global for same abbreviation.
- **TF-259: File-Type-Aware Templates** - Done. Automatic template selection based on active editor's `languageId`. Optional `fileTypes` array on Template interface (e.g. `["java", "kotlin"]`). `findTemplateForLanguage()` in `templatePicker.ts`. Setting `verba.autoSelectTemplate` (default: `true`). Fallback to last manually chosen template. Built-in defaults: JavaDoc → java/kotlin, Markdown → markdown.
- **TF-264: Dictation History with Full-Text Search** - Done. Persistent dictation history with full-text search via globalState. Browse via Quick Pick (`dictation.showHistory`), search across raw transcript and cleaned text (`dictation.searchHistory`), re-insert or copy past dictations. Three actions: insert at cursor, copy to clipboard, show details. Configurable max entries (`verba.history.maxEntries`, default 500). Privacy: history stays local, never sent to APIs.
- **TF-260: Continuous Dictation** - Done. Longer dictation sessions with Deepgram Nova-3 WebSocket streaming. ffmpeg captures microphone audio (raw PCM to stdout), piped directly to Deepgram's real-time transcription API. Deepgram's built-in VAD handles pause detection and utterance segmentation — no ffmpeg silencedetect, no segment extraction. Each completed utterance goes through Claude cleanup, then insertion. New command `dictation.startContinuous` (`Cmd+Shift+Alt+D`). Deepgram API key via SecretStorage (Bring-Your-Own-Key). Per-utterance undo and history records.
- **TF-272: Deepgram Consolidation** - Done. Replaced OpenAI Whisper API with Deepgram Nova-3 pre-recorded API for single-shot dictation. Both single-shot and continuous now use Deepgram (shared API key). `openai` npm package retained for embeddings only. Cost reduced from $0.006/min (Whisper) to $0.0043/min (Deepgram).

### macOS App (Tauri, 1.0.0)

Sub-issues of TF-518. A system-wide dictation menu-bar app for macOS, built on
`@verba/core`. **Stable, version 1.0.0** (VERBA-54), in daily use — no notarized
distributable yet; installed by building from source (`just macos-build`), for
development `just macos-dev` (or `npm run tauri dev` from `apps/macos`). The
version lives in `apps/macos/package.json`, `src-tauri/Cargo.toml` and
`src-tauri/tauri.conf.json` (plus both lockfiles); a test in `about.rs` keeps
them equal.

- **Tray accessory app** - No Dock icon; lives in the menu bar.
- **Global hotkey** (`Control+Alt+D`) - Toggles microphone capture (`apps/macos/src/main.ts`).
- **Push-to-Talk / Toggle on right ⌘ / right ⌥** (VERBA-11) - `activation.mode` (`push-to-talk` default / `toggle` / `both`, tray submenu "Aktivierung", read live per key event): hold = push-to-talk, a clean tap = toggle (tap starts, next tap stops; the **stop** key decides insert vs. submit). A tap counts only on release and only if no other key/modifier/mouse button was involved (`activation.rs` tracker → `chorded`), so right-⌘+C or the right ⌥ in `Ctrl+Alt+D` never toggle. Under Secure Input (on at any point of the press) a tap neither starts nor stops a latched recording (chords like right-⌘+V are invisible); Esc, `Ctrl+Alt+D` and a held release still work. **Esc** discards a running recording (any mode/source: `stop_capture` + `discard_capture`, nothing transcribed or stored) — except an Esc that closes an open Verba menu, opened by shortcut or click (VERBA-46/47); passive tap, so Esc also reaches the frontmost app. Target app = frontmost at stop, as before.
- **Native microphone capture** - `cpal` → WAV on a dedicated capture thread (`src-tauri/src/audio.rs`).
- **Native Deepgram transcription** - Plain Rust REST call (`src-tauri/src/transcribe.rs`). Required because `@deepgram/sdk`'s `AbstractRestClient` refuses to run in any browser-like environment — including Tauri's WebView — so `@verba/core`'s SDK-based `DeepgramProvider` cannot be reused here; see `deepgramTauriProvider.ts`.
- **Offline transcription** (VERBA-17) - whisper.cpp compiled into the app (`whisper-rs` + Metal, `whisper_local.rs`; build needs `cmake`). `transcription.provider: "local"` (tray "Provider") transcribes on the Mac: no key, no network, no cost, a missing model is an error and never a switch to the cloud. `transcription.localModel` (tray "Lokales Modell", same list/default `base` as VS Code; a Rust test checks `src/extensionHelpers.ts`) is downloaded from the tray (`models.rs`) to `app_data_dir/models/`, verified (LFS size + SHA-256) before use. Deepgram → local fallback only when Deepgram cannot connect (`deepgram_offline` sentinel) and a model is downloaded (HUD "Offline – lokal transkribiert"). The cleanup still sends text to Claude (local cleanup = VERBA-15).
- **Accessibility paste + clipboard restore** - `paste_text` (`src-tauri/src/paste.rs`) writes the clipboard, sends a synthetic ⌘V into the frontmost app, then restores the previous clipboard content even if the paste fails.
- **Config system** - JSON file at `~/.config/verba/config.json` (XDG), resolved through `@verba/core`'s shared config schema.
- **Template picker + tray settings** - Tray submenus (`src-tauri/src/menu.rs`) switch the active template, transcription provider, cleanup/transcription language, and activation mode ("Aktivierung"); each change writes the config file and emits `config:changed` for the frontend to re-apply live.
- **HUD visualization** - Non-activating, click-through pill window showing idle/recording/transcribing/processing state (`src-tauri/src/hud.rs`, `apps/macos/src/visualization/*`).
- **Keychain-backed secrets** - Deepgram/Anthropic API keys stored via the `keyring` crate (`src-tauri/src/secret.rs`), with an env-var override for local development.
- **Agent Prompt template + scope resolution** (TF-531) - The shared `Agent Instruction` template turns a spoken instruction into a structured agent prompt (`## Ziel / ## Scope / ## Constraints / ## Unklar`; `## Ziel` mandatory, empty sections omitted, headers follow the dictation language, no invented paths). On macOS, `## Scope` is resolved by mapping the focused herdr pane to its repo (`detect.rs` cwd) and running the native `grepai_search` command (`grepai.rs`, `--json`) against it; unresolvable references go under `## Unklar`. Two runtime invariants make it usable: multi-line prompts are delivered as **one** block (bracketed paste in `insertText.ts` / herdr `send-text`) instead of being submitted line-by-line, and the run-loop **heartbeat** (`heartbeat.rs`) keeps the flow from stalling at "Verarbeite mit Claude…".
- **Menu shortcut** (VERBA-46) - A keyboard shortcut opens the tray menu like a click on the menu-bar icon: default `Ctrl+Alt+M` (classic shortcut via the global-shortcut plugin), or a modifier-only combination such as ⌃⌥⌘ (clean release, no other key/modifier/pointer, no Secure Input; detected by the activation event tap). Config `shortcuts.openMenu` (`null`/`""` = off, invalid = warning + default), applied live.
- **About panel** (VERBA-49) - Tray "Über Verba…" shows the native About panel with version `1.0.0`, the build stamp ("Version 1.0.0 (b44819c, 2026-12-20)", `+dirty`/`unknown`), embedded by `build.rs`, and the note "Aus dem Quellcode gebaut, nicht von Apple notarisiert." (text key `about.buildNote`, VERBA-50); focus goes back to the previous app when it closes (`about.rs`).
- **Interface language** (VERBA-50) - Tray, tooltip, HUD, notifications, windows and key prompt in German or English (`uiLanguage`: `auto` = macOS system language, `de`, `en`; tray submenu "Sprache der Oberfläche"), from one table per language (`apps/macos/src/locales/*.json`) shared by Rust and the WebViews; applied live.
- **Cost overview** (VERBA-51) - Each dictation's API cost (Deepgram by billed audio seconds, also for "no speech"; Claude by cleanup tokens; Esc-discarded recordings cost nothing) is recorded with core's shared `CostTracker` in `store.json` (atomic, corrupt file backed up — VERBA-48). Tray: disabled line "Kosten: Session $x · Monat $y" + "Kostenübersicht…" (`costs` window: cards per model, Session/Monat, estimate note with price date, "Zurücksetzen…" deletes everything after confirmation).
- **Dictation history** (VERBA-13) - Local SQLite history (`history.rs`, FTS5 trigram search) of every finished dictation with text: raw + cleaned text, template, target app (read when recording stops), delivery outcome. Nothing is stored while Secure Event Input is on (checked at recording stop via `frontmost_app_info.secureInput` and again in `history_insert`). Tray "Historie öffnen…" opens the `history` window (search, Enter = copy, ⌘Enter = re-insert); re-insert is one native command that hands focus back to the app that was frontmost when the window opened *before* hiding and pasting, and pastes nothing if that fails. Policy keys `history.enabled/retentionDays/maxEntries/saveAudio` are macOS-only (`src/history/historyConfig.ts`, not core). External readers use the read-only view `history_v1` (`docs/macos/history-schema.md`, basis for VERBA-14).

## Git Workflow

- **Branching:** `main` is the stable release branch, `develop` is the integration branch
- **PRs always `feature/*` -> `develop`** — never directly to `main`
- **Releases:** `develop` is merged into `main` when a release is due
- **Feature Branches:** `feature/<issue-id>-<description>` (e.g. `feature/tf-250-terminal-dictation`)

## Release Workflow (release-please)

Releases are fully automated via [release-please](https://github.com/googleapis/release-please).

### How it works

1. **Feature branches → `develop`**: Use emoji-prefixed conventional commits via `/commit` (e.g. `✨ feat:`, `🐛 fix:`) — as usual
2. **`develop` → `main`**: **Squash-merge** with a **clean conventional commit message** (no emoji prefix). Example: `feat: API Key Management, Cost Tracking, Security Fixes`
3. release-please detects the merge and opens a **Release PR** (`chore(main): release verba X.Y.Z`) that bumps `package.json` / `.release-please-manifest.json` and prepends a `## [X.Y.Z]` section to `CHANGELOG.md`
4. **Enrich the Release PR's CHANGELOG** (mandatory — see below), then merge it → tag, GitHub Release, and VSIX artifact are created automatically
5. **Back-merge `main` → `develop`** (mandatory — see below) to reconverge the histories

### Why squash-merge without emoji?

release-please cannot parse emoji-prefixed conventional commits (`✨ feat:` → not recognized). The squash-merge onto `main` produces a single clean commit that release-please understands. All granular emoji commits remain in the `develop` history.

### Post-release back-merge (mandatory)

The squash-merge in step 2 (and the Release-PR merge in step 4) puts a commit on `main` that is **not a descendant** of `develop`'s granular commits, so afterwards `develop` and `main` share only the pre-release merge-base. Skip the back-merge and the **next** `develop → main` PR surfaces dozens of `add/add` conflicts — pure history artifacts, not real content conflicts. After **every** release, reconverge:

```bash
git checkout develop
git merge -X theirs origin/main   # post-release: main = develop's code + release bumps → main wins
git diff origin/main              # MUST be empty — develop's tree now equals main's; only history changed
git push origin develop
```

Use `-X theirs` for the *post-release* sync so `develop` adopts the version bump, manifest, and the finalized CHANGELOG (empty `[Unreleased]` + the new `[X.Y.Z]` section); resolve any residual rename/delete conflict toward `main`. `develop` must end up a descendant of `main` again (`git merge-base --is-ancestor origin/main develop`).

**Recovery (only if a past release skipped the back-merge and `develop → main` already conflicts):** back-merge the *other* direction first — `git checkout develop && git merge -X ours origin/main` (here `develop` is the newer superset, so **develop wins**), verify `git diff origin/develop` is empty (no content change, history only), push, then proceed with the release.

### CHANGELOG detail (mandatory before merging the Release PR)

release-please generates only a **one-line** `## [X.Y.Z]` entry from the squash-commit subject — not sufficient (see the CHANGELOG convention below). The Keep-a-Changelog detail lives in the hand-written `## [Unreleased]` section on `develop`. Before merging the Release PR, edit **its** branch (`release-please--branches--main--components--verba`): delete the generated one-liner and lift the `[Unreleased]` entries into the `[X.Y.Z]` section (keep release-please's compare link + date), leaving `[Unreleased]` empty. **Do not push anything else to `main` before merging the Release PR** — release-please force-pushes its branch on every `main` push and would overwrite the edit.

### Configuration files

- `release-please-config.json` — release type, changelog sections, bootstrap SHA
- `.release-please-manifest.json` — current version tracker (updated automatically by release-please)

### Release scope

release-please versions the **VS Code extension only** (`package.json` at the repo root). The macOS app (`apps/macos`, version 1.0.0, versioned by hand) has no notarized distributable or CI packaging yet — it has no release path and is kept out of the release-please flow entirely.

## Conventions

- **CHANGELOG.md is always written in English** — all entries, descriptions, and examples must be in English
- Extension name: `verba`
- Command prefix: `dictation.`
- Main command: `dictation.start` (`Cmd+Alt+V` / `Ctrl+Alt+V`)
- Terminal command: `dictation.startFromTerminal` (same shortcut when terminal is focused)
- Audio device command: `dictation.selectAudioDevice` (microphone selection via Quick Pick)
- Template command: `dictation.selectTemplate` (`Cmd+Alt+T` / `Ctrl+Alt+T`) — switch template without recording
- API key management: `dictation.manageApiKeys` — view (masked), update, or delete stored API keys
- Cost overview: `dictation.showCostOverview` — WebView panel with per-model API usage costs (session + total)
- Glossary generator: `dictation.generateGlossary` — scan workspace for project-specific terms, review via Quick Pick, merge into `.verba-glossary.json`
- Dictation history: `dictation.showHistory` — Quick Pick with recent dictations, filter, re-insert or copy
- Search history: `dictation.searchHistory` — full-text search across all dictations (raw transcript + cleaned text)
- Clear history: `dictation.clearHistory` — delete all saved dictations (with confirmation)
- Continuous dictation: `dictation.startContinuous` (`Cmd+Shift+Alt+D` / `Ctrl+Shift+Alt+D`) — start/stop continuous mode with automatic pause segmentation
- API keys are stored exclusively via `vscode.SecretStorage` (never in plaintext)
- TypeScript strict mode
- Follow VS Code Extension best practices
- **Stale `@verba/core` dist:** hosts import `@verba/core` from `dist/` (package `main` → `dist/index.js`), not `src/`. After changing `packages/core/src/**`, run `npm run compile:core` — `just macos-*` does this automatically; a direct `npm run tauri dev` does not. A stale `dist/` manifests as a dead macOS hotkey with no notification (see "Monorepo Layout" for the full rule).
- **macOS config schema:** top-level bare keys (`language`, `transcription.language`, `glossary`, `expansions`, `templates`, `activeTemplate`, `audioDevice`, `activation.mode`/`activation.holdThresholdMs`, `shortcuts.openMenu`, `uiLanguage`, macOS-only `history.*`) — **no** `verba.` prefix. A VS Code–style `verba.language` key is silently ignored. Templates are all-or-nothing: one invalid entry falls back to the 10 bundled defaults. Config lives at `~/.config/verba/config.json` (XDG).
- **macOS stable signing (VERBA-42):** `just macos-build` signs `Verba.app` with the Apple Development identity from `APPLE_SIGNING_IDENTITY` or the git-ignored `apps/macos/.signing-identity` (never commit an identity); without one it warns and builds ad-hoc. Ad-hoc builds get a cdhash-based designated requirement, so TCC (Input Monitoring, Accessibility, Microphone) and Keychain ACLs forget the app on every rebuild — always test permission/Keychain behaviour on a signed build. Signed builds use Hardened Runtime with `apps/macos/src-tauri/Entitlements.plist` (only `com.apple.security.device.audio-input` — removing it makes the microphone record silence; never add `cs.allow-dyld-environment-variables` / `cs.disable-library-validation`, which would re-open dylib injection into a process holding the TCC grants). After a signed build the recipe verifies the signer and the audio-input entitlement; an ad-hoc fallback warns before and after the build. Moving from ad-hoc to signed once requires re-adding Verba in Input Monitoring/Accessibility, allowing the microphone (if needed after `tccutil reset Microphone ch.talent-factory.verba`) and choosing "Always Allow" at the first Keychain prompt (steps in `docs/macos/installation.md` → "One-time migration").

## Monorepo Layout

npm workspaces (`workspaces: ["packages/*", "apps/*"]` in the root `package.json`):

| Path | Package | Purpose |
|------|---------|---------|
| `packages/core` | `@verba/core` | Platform-agnostic dictation logic shared by both hosts: pipeline, `CleanupService`, config schema (`resolveConfig`), adapter contracts, portable Deepgram provider, cost tracking (`costs.ts`: `CostTracker`, `COST_PRICES` with `asOf`, `aggregateRecords`, formatters; month = calendar month, local time). Compiled to `dist/` (package `main` → `dist/index.js`). |
| repo root | `verba` | The VS Code extension — the shipped flagship. Imports `@verba/core` from `dist/`. |
| `apps/macos` | (Tauri app, unpublished) | The macOS app — system-wide menu-bar dictation, version 1.0.0, built from source. TypeScript frontend (`src/`) + Rust backend (`src-tauri/`). Imports `@verba/core` from `dist/`. |
| `packages/mcp` | `@verba/mcp` (private) | MCP server `verba-mcp` (VERBA-14): `verba_transcribe`, `verba_list_templates`, `verba_get_glossary`, opt-in `verba_list_history`/`verba_search_history`. stdio or `--http` on 127.0.0.1 with bearer token; read-only `SecretStore` (never stores/deletes keys). Imports `@verba/core` from `dist/` (`npm run compile:mcp`). Docs: `docs/mcp-server.md`. |

**Build rule:** "Hosts import `@verba/core` from `dist/` (package `main` → `dist/index.js`), not `src/`. After changing `packages/core/src/**`, run `npm run compile:core` — `just macos-*` does this automatically; a direct `npm run tauri dev` does not." A stale dist manifests as a dead macOS hotkey with no notification.

## Architecture

Monorepo: `packages/core` (`@verba/core`) holds the platform-agnostic dictation logic — pipeline, `CleanupService`, config schema, adapter contracts — compiled to `dist/` and imported by both hosts.

```
                    packages/core (@verba/core)
              pipeline · CleanupService · config schema
                              │  compiled to dist/
              ┌───────────────┴────────────────┐
              │                                 │
   repo root — VS Code host           apps/macos — macOS host
```

### VS Code host

```
Microphone --> ffmpeg (WAV) --> Deepgram API    --> Claude API --> Editor/Terminal
                            \-> whisper.cpp CLI /   (Template)
```

| Module | Purpose |
|--------|---------|
| `recorder.ts` | ffmpeg child process for audio recording (macOS/Linux/Windows) |
| `transcriptionService.ts` | Thin orchestrator selecting between `core/deepgramProvider.ts` and `localWhisperProvider.ts` |
| `localWhisperProvider.ts` | Desktop-only offline transcription via whisper.cpp CLI |
| `core/adapters.ts` | Platform-agnostic adapter interfaces (`SecretStore`, `Notifier`, `KeyValueStore`, `AudioBytesReader`, forward-looking `AudioCapture`/`TextSink`/`ConfigProvider`) for the `@verba/core` boundary |
| `core/cleanupService.ts` | Anthropic Claude API integration (streaming, course correction, voice commands, glossary, text expansions) |
| `core/deepgramProvider.ts` | Portable Deepgram Nova-3 cloud transcription (audio bytes and API-key prompt injected) |
| `core/transcription.ts` | Shared transcription contracts (`TranscriptionBackend`, `TranscriptionResult`) and transcript validation |
| `core/pipeline.ts` | Processing stage orchestration |
| `templatePicker.ts` | Quick Pick menu for template selection |
| `insertText.ts` | Text insertion into editor or terminal (multi-cursor, selection replacement) |
| `statusBarManager.ts` | Status bar display (Idle/Recording/Transcribing/Processing with character counter) |
| `costTracker.ts` | Re-exports `CostTracker`/`UsageRecord` from `@verba/core` (`costs.ts`, VERBA-51); persistence via globalState, key `verba.costRecords` |
| `costOverviewPanel.ts` | WebView panel for cost overview (card layout, session/total toggle) |
| `wavDuration.ts` | WAV file duration calculation from PCM header (for Deepgram cost tracking) |
| `glossaryGenerator.ts` | Scans workspace for project-specific glossary terms (metadata, symbols, docs) |
| `historyManager.ts` | Dictation history with globalState persistence and full-text search |
| `historyCommands.ts` | Quick Pick UI for browsing, searching, and acting on history entries |
| `continuousRecorder.ts` | Deepgram WebSocket streaming, ffmpeg audio capture, EventEmitter |

### macOS host

```
Microphone --> cpal (WAV) --> native Deepgram (Rust REST) --> Claude API (Template) --> Accessibility paste
```

| Module | Purpose |
|--------|---------|
| `apps/macos/src/main.ts` | Registers the global hotkey (`Control+Alt+D`) and dispatches hotkey events to the controller |
| `apps/macos/src/wiring.ts` | Builds the production dependency set (Tauri IPC, Keychain-backed adapters, window UI) and hands it to the controller |
| `apps/macos/src/controller.ts` | Owns the dictation flow (hotkey → capture → transcribe → cleanup → deliver) on top of injected host adapters; toggles the run-loop heartbeat (`setDictationActive`) around the flow; kept free of `@tauri-apps/api` for testability |
| `apps/macos/src/deepgramTauriProvider.ts` | Calls the native `deepgram_transcribe` Rust command instead of `@deepgram/sdk`, which cannot run inside Tauri's WebView |
| `apps/macos/src/config/verbaConfig.ts` | Reads the config file via Tauri IPC and resolves it through `@verba/core`'s `resolveConfig`; `agentContextSnippets` resolves agent-surface code scope via the native `grepai_search` command (empty on any failure — graceful degradation) |
| `apps/macos/src/visualization/*` | Drives the tray icon/tooltip and HUD window from the current dictation state |
| `apps/macos/src/ui.ts` | Minimal DOM UI for the (normally hidden) main window: transcript display, dismissible API key form (`showKeyForm`), `hideWindow`, Accessibility onboarding |
| `apps/macos/src/keyPrompt.ts` | `KeyPromptCoordinator` (VERBA-40): the only way the dictation flow asks for an API key. A key prompt runs mid-flow and must focus the Verba window, so every close (Save/Cancel/timeout) re-activates the dictation's target app (`restore_focus`, while Verba is still active — macOS 14+ cooperative activation) and then hides the window, **before** the flow continues; otherwise the later ⌘V lands in Verba. The target app is captured once per dictation when recording stops (`captureFlowTarget`, controller `captureKeyPromptTarget`, before `stop_capture`; a failure there never skips `stop_capture`) — VERBA-41: when a prompt opens after a denied Keychain dialog, Verba or `SecurityAgent` is frontmost, so reading it then is only the fallback when Verba itself was frontmost at stop; if the capture read failed, focus counts as lost. Single-flight (never two forms); the key-prep timeout signal dismisses an open form and blocks a late one. Every IPC call is bounded; `takeFocusLost()` waits (bounded) for pending hand-backs, and if focus could not be returned the controller shows the transcript instead of pasting |
| `apps/macos/src/cleanupKey.ts` | `CleanupKeyGate`: resolves the Anthropic key **before** the 30s cleanup timeout (controller `cleanup.prepareApiKey`, under the key-prep bound). Core's `CleanupService` would otherwise prompt inside `process()`, where the cleanup timeout could close the form mid-typing. `TauriCleanupService.promptForApiKey` only hands over the prepared key, never opens a form. Mirrors core's unexported `anthropic-api-key` storage key |
| `apps/macos/src/history/*` | Dictation history frontend (VERBA-13): `historyConfig.ts` resolves the macOS-only `history.*` keys (defaults on / 90 days / 5000 / no audio); `historyEntry.ts` IPC shapes; `historyModel.ts` pure window logic (tested); `historyView.ts` the `history` window (`history.html`, own Vite entry). `adapters/historyStore.ts` is the controller's `history` port: `captureTarget` (`frontmost_app_info`, read at stop next to VERBA-41's capture) and `record` (`history_insert`, policy read per call). `pruneAllowed` is false while `config.json` is malformed or a retention value invalid: then nothing is pruned (defaults must never delete what the user meant to keep). The controller records after delivery on every path with text (in `finally`, before the heartbeat stops), bounded by `historyTimeoutMs`; never when Secure Input was on at stop or blocked the paste (Rust re-checks at write time). The template name comes back from `cleanup.process` via its `meta` argument |
| `apps/macos/src-tauri/src/config.rs` | Reads (`read_config`, for the frontend; `{}` if absent, an error if unreadable) and writes (`write_config_key`, for tray-menu changes) `~/.config/verba/config.json` (XDG); parsing/validation happen in `@verba/core`, not here. VERBA-43: all writes to that file go through this module. `prepare_write` refuses (file left byte-for-byte unchanged, error names the path) invalid JSON, a non-object, an unreadable file, a file without any write bit (`readonly()`; a rename would otherwise replace it) and a dangling symlink/loop; each refusal carries a `WriteRefusal` reason (`label()` in the interface language for the tray). Writes are atomic (`write_atomically`: temp file in the same dir, fsync, rename, best-effort dir fsync, mode bits kept; temp removed on every error) and go through a symlink to its final target (`canonicalize`). `ensure_config_exists_at` (for "Konfiguration öffnen…") creates `{}` only via exclusive create; `config_write_blocked` drives the tray warning. Tests use the `_at(path)` variants on temp dirs — never set `XDG_CONFIG_HOME` in tests (process-wide) |
| `apps/macos/src-tauri/src/menu.rs` | Tray settings menu (provider, cleanup/transcription language, active template, activation mode); writes the config file and emits `config:changed`. VERBA-43: a refused/failed write emits no `config:changed`, rebuilds the menu (restores the checkmark macOS flipped) and sends a best-effort native notification (the plugin reports success even with notifications off, so it is not the signal). The signal is the first menu entry "⚠ <path>: <reason> – Tray-Änderungen werden nicht gespeichert (öffnen…)" (click = `open_config`, which on failure notifies and reveals the file in the Finder): live refusals come from `config_write_blocked()`, a pure write failure (`WriteFailed`) is remembered in `LAST_WRITE_FAILURE` until a write succeeds or "Konfiguration neu laden". `config_warning_changed()` is polled by `permissions.rs` every 3 s and rebuilds the menu when the warning would change |
| `apps/macos/src-tauri/src/store.rs` | JSON-file key/value store (`<app config dir>/store.json`, holds `verba.costRecords`) backing the frontend `TauriKeyValueStore`. VERBA-48: writes are atomic (`fsutil::write_atomically`); `kv_load`/`kv_set` are async (`spawn_blocking` — a sync command would run on the main thread), read-modify-write is serialized by a static mutex and the frontend sends one write at a time (`SerialQueue` in `TauriKeyValueStore`, so the native writes keep their order); a file that is not a valid JSON object is renamed to `store.json.corrupt-<ms>` (never overwriting an earlier backup) and reported by a native notification, then the store starts empty — unlike `config.json` it is app data, so backing up beats refusing every write. Empty file = empty store; an unreadable file is neither moved nor overwritten (error). Tests use `load_at`/`set_at` on temp dirs |
| `apps/macos/src-tauri/src/i18n.rs` + `apps/macos/src/i18n.ts` | Interface language (VERBA-50): German/English texts for tray, tooltip, HUD, notifications, windows and key prompt from **one** table per language, `apps/macos/src/locales/{de,en}.json` (TS imports them, Rust via `include_str!`; keys flat, placeholders `{name}`). New UI text = a key in **both** files (parity test in `i18n.test.ts`; Rust test checks every `tr("…")` key exists) — no string literals in tray/notification code. Only Rust resolves the language: `uiLanguage` (`auto`/`de`/`en`, core schema) or for `auto` the first `NSLocale.preferredLanguages` entry (German → `de`, else `en`); refreshed on every menu build. WebViews ask via `ui_language` (`syncUiLanguage`) at startup, on `config:changed` and when a window opens — never `navigator.language`. Logs stay English; `@verba/core` messages (shared with VS Code) stay English |
| `apps/macos/src-tauri/src/fsutil.rs` | `write_atomically` (temp file in the same dir, fsync, rename, best-effort dir fsync, mode bits kept, temp removed on every error), shared by `config.rs` (wraps it in `WriteError`) and `store.rs` |
| `apps/macos/src-tauri/src/costs.rs` | Cost overview (VERBA-51): keeps the last snapshot the main WebView published (`costs_publish`; opaque JSON + tray line) and rebuilds the tray when the line changes; the `costs` window reads it via `costs_snapshot` (never waits on the hidden main WebView). `costs_reset` / opening the window emit `costs:reset-requested` / `costs:refresh-requested` to `main` plus a short heartbeat burst; the main WebView answers with a new publish → `costs:changed`. Window created once, only hidden: open records the frontmost pid; close (Esc → `costs_close`, red button) hands focus back only while Verba is frontmost, no other Verba window has keyboard focus (`focus::other_verba_window_focused`, excluding `costs` — *focused*, not merely visible: a Verba window left open behind other apps must not keep the next ⌘V in Verba) and the About panel is not open (`about::panel_open`), then hides. Tray texts come from `i18n.rs` (VERBA-50) |
| `apps/macos/src/costs/*` | Cost overview frontend (VERBA-51): `costTracking.ts` (`MacCostTracking`, the controller's `costs` port) builds core's `CostTracker` only in `controller.init()` **after** `store.init()` (a tracker on the empty cache would overwrite the stored records) and not at all when that load failed (`TauriKeyValueStore.loadFailed`: no costs this session, a warning, nothing stored is touched) and publishes after init/track/reset; the main WebView is the only writer of `verba.costRecords` — the window resets via Rust. `costModel.ts` pure snapshot/tray line/card lines (tested), `costText.ts` German texts (VERBA-50), `costsView.ts` the `costs` window (`costs.html`, own Vite entry) |
| `apps/macos/src-tauri/src/secret.rs` | Keychain-backed secret store (via the `keyring` crate), exposing `secret_get`/`secret_set`/`secret_delete`. Debug-only `VERBA_SIMULATE_KEYCHAIN_READ_FAILURE=deepgram\|anthropic\|all` makes `secret_get` fail without touching the Keychain: `deepgram`/`all` reproduce the mid-flow Deepgram key prompt; `anthropic` does **not** prompt — the cleanup store is in `'throw'` mode (`ResilientSecretStore`), so `CleanupKeyGate.prepare` rejects, cleanup is skipped with a "cleanup skipped" warning notification and the raw transcript is pasted (the Anthropic prompt itself is reproduced only with no key stored). An env key (`DEEPGRAM_API_KEY`, `ANTHROPIC_API_KEY`, `VERBA_*` variants) wins before the Keychain read and masks the simulation. A dev binary started from a terminal records with the terminal's Microphone grant, so without that grant every dictation ends in "no speech" |
| `apps/macos/src-tauri/src/transcribe.rs` | Native Deepgram REST transcription call (Rust), replacing the SDK-based provider that cannot run in the WebView. Returns `audioDurationSec` (from the WAV header, `wav_duration_sec`) on a successful, i.e. billed, response; `DeepgramTauriProvider.takeBilledAudioSec()` keeps it even when the transcript is then empty (`NoSpeechError`), and the controller records it after every transcription attempt (VERBA-51) |
| `apps/macos/src-tauri/src/whisper_local.rs` | Offline transcription (VERBA-17): `whisper_transcribe` reads the WAV (any rate/channels → 16 kHz mono f32, box-filter resample), skips near-silence (RMS of the loudest 50 ms frame → "no speech"), runs whisper on `spawn_blocking` with the glossary as initial prompt and `multi` = auto-detect; no-speech windows are left to whisper.cpp's own threshold (no extra filter). The `WhisperContext` is cached per model file (`whisper_preload` loads it ahead); at exit (`atexit`) runs are aborted and awaited ≤ 3 s, the cache is freed, and a load still running ends the process with `_exit` (ggml's Metal teardown would SIGABRT on live buffers); cancellation reaches whisper.cpp's abort callback via `cancel::run_cancellable_with`. Error prefix `whisper_model_missing` is mirrored in `whisperTauriProvider.ts` (test-checked) |
| `apps/macos/src-tauri/src/models.rs` | Whisper model catalogue (= VS Code's `WHISPER_MODELS`), files in `app_data_dir/models/`, one download at a time: HF request without redirect for `x-linked-etag`/`x-linked-size`, stream into `<file>.part`, verify size + SHA-256, rename. Progress goes to the tray's "Lokales Modell" entry via `menu::set_download_line` (text update without rebuild), cancel by clicking it; end = notification + menu rebuild + `config:changed`. `whisper_model_status` for the frontend |
| `apps/macos/src/transcriptionSwitch.ts` + `apps/macos/src/whisperTauriProvider.ts` | Frontend side of VERBA-17: `TranscriptionSwitch` (the controller's `deepgram` port) reads `transcription.provider` per dictation, routes to `DeepgramTauriProvider` or `WhisperTauriProvider`, skips the Deepgram key in local mode, sets the 120 s local bound (`timeoutMs`/`kind` on the port) and does the offline fallback (`offlineFallback` → HUD). `OFFLINE_SENTINEL` mirrors `transcribe.rs` (test-checked) |
| `apps/macos/src-tauri/src/detect.rs` | Surface detection (frontmost app / herdr / AX title); also extracts the focused herdr pane's repo root — `cwd` for agent panes, `foreground_cwd` for shell panes (`foreground_cwd` often points at an MCP subprocess in a foreign repo) — for scope resolution |
| `apps/macos/src-tauri/src/grepai.rs` | Native `grepai_search` command (TF-531): shells `grepai search … --limit N --json` in the pane repo and parses the JSON into `<context>` snippets. **`--json` is required** — grepai's default box output is not parseable (was the reason `## Scope` was silently empty). Skips repos without `.grepai/`; 5s timeout; empty on any failure |
| `apps/macos/src-tauri/src/activation.rs` | Passive `CGEventTap` (ListenOnly) for right ⌘ / right ⌥ and Esc (VERBA-11). Masks `flagsChanged`, `keyDown` and mouse-down; a pure tracker (`step`, state in one `AtomicU8`, unit-tested) emits `ptt:down({intent, chorded})`, `ptt:chord` (a held clean press just became a chord → the controller drops a pending hold), `ptt:up({intent, chorded, secureInput, heldMs})` (right key by its device flag bit, so a left ⌘/⌥ held alongside never hides the release; `secureInput` = on at any point of the press; `heldMs` decides hold vs. tap in `both` mode, not the WebView timer) and `verba:escape`; the tracker resets when the tap is re-armed — no other keystroke ever leaves Rust. Knows nothing about `activation.mode`; the controller (`handlePttDown`/`handlePttUp`/`handleCancel`, recording source `hold` vs. `latched`) decides. Also owns the VERBA-38 liveness counters (only `flagsChanged` counts) |
| `apps/macos/src-tauri/src/menu_shortcut.rs` | Tray menu from the keyboard (VERBA-46): pure `combo_step` tracker for a modifier-only combination (e.g. ⌃⌥⌘; the default `Ctrl+Alt+M` is a classic shortcut and takes the `open_tray_menu` path), fed every input of the `activation.rs` tap (`observe`); fires on release when all required modifiers were held together with nothing else (key, extra modifier, Fn, pointer) and Secure Input never on. Opens the menu via `tray_by_id("verba-tray").with_inner_tray_icon(show_menu)` (tray-icon `performClick` on the NSStatusItem) on a spawned thread — the call returns only when the menu closes, so never on the tap thread. While that menu is open (`menu_open`) a second opening is skipped, Esc is not emitted as `verba:escape` (it closes the menu, it must not discard a recording; VERBA-47: the same for a click-opened menu via `NSMenuDid{Begin,End}TrackingNotification` observers on top-level menus, plus 300 ms grace after close — `esc_belongs_to_menu`) and `paste_text` waits for it — or, VERBA-59, for any tracked top-level menu such as the click-opened tray menu, whose target app the begin-tracking observer records — to close (≤ 60 s) and pastes only if the app frontmost before it opened is frontmost again, else leaves the text on the clipboard (`focus-changed` outcome). An open request the main thread runs > 500 ms late (busy in a click-opened menu) is dropped. A clean right-⌘/⌥ press held alone past `activation.holdThresholdMs` (startup value, as the controller; not in `toggle` mode, live via `set_menu_shortcut`) blocks both paths (`ptt_down`/`ptt_chorded`/`ptt_up`; a hold recording may run, its ⌘V would land in the menu). Commands `set_menu_shortcut` (modifier mask + hold threshold, off until the frontend sets it) and `open_tray_menu` (classic shortcut path). Frontend side: `apps/macos/src/menuShortcut.ts` (`MenuShortcutBinding`, applied at startup and on `config:changed`; only unregisters its own accelerator) |
| `apps/macos/src-tauri/src/heartbeat.rs` | Run-loop heartbeat: while a dictation is mid-flight, a native thread emits `verba:heartbeat` ~every 200ms to wake the tao event loop, so a native command's IPC response reaches the hidden WebView **without a key press**. Fixes the "stuck at 'Verarbeite mit Claude…' until I press Cmd again" stall — `disable_app_nap` (lib.rs) alone does NOT cover the WKWebView occlusion throttle of a hidden window |
| `apps/macos/src-tauri/src/permissions.rs` | Passive startup + 3s-polled check of Input Monitoring (`CGPreflightListenEventAccess`) and Accessibility (`AXIsProcessTrusted`), never triggering the system prompt (VERBA-36). While a grant is missing the tray menu starts with "⚠ … fehlt – Einstellungen öffnen…" entries (deep-link to the privacy pane), the post-update remedy and the `Ctrl+Alt+D` fallback; the tray title gets a "⚠" prefix and the tooltip a warning (`set_tray_state` decorates the frontend strings). Needed because a `ListenOnly` event tap is usually still *created* without Input Monitoring but receives no events, and notification banners are often invisible. Debug-only `VERBA_SIMULATE_MISSING_PERMISSIONS=input\|accessibility\|all` previews the notice. Also shows the VERBA-38 "Push-to-Talk empfängt keine Tastatur-Events" notice when `tap_liveness.rs` judges the PTT tap silent; `VERBA_SIMULATE_MISSING_PERMISSIONS=tap-silent` (debug) freezes the tap counter to preview it |
| `apps/macos/src-tauri/src/tap_liveness.rs` | PTT event-tap liveness check (VERBA-38): compares the tap's lock-free `flagsChanged` counters (`activation.rs` `tap_counters`) with the HID system's hardware modifier activity (`CGEventSourceSecondsSinceLastEventType`, HIDSystemState; no TCC requirement documented by Apple, works without Input Monitoring per third-party reports — not verified here). `TapVerdict::Silent` = modifier presses in ≥4 poll intervals over ≥20s with zero tap events; `TapVerdict::Failed` (own tray wording) = tap install failed or its run loop ended. Only a tap event clears the verdict; the window also restarts (verdict kept) on tap re-arm (at most once per 60s wall-clock cooldown) and poll gap (sleep); not applicable / not installed resets the tracker; intervals with Secure Event Input on *at poll time* never count. Pure `LivenessTracker::observe`, unit-tested; driven by the `permissions.rs` poller, which logs verdict changes |
| `apps/macos/src-tauri/src/focus.rs` | `frontmost_app_pid` (frontmost app, `None` if it is Verba) and `restore_focus(pid)`: re-activates that app via `NSRunningApplication` and resolves `true` only once it is frontmost (≤1s poll; each AppKit step in its own `objc2::rc::autoreleasepool`, since the Tokio blocking thread has no pool). Used by `KeyPromptCoordinator`; `NSApplication.hide` is avoided because it hides every Verba window, the HUD included |
| `apps/macos/src-tauri/src/history.rs` | Dictation history store (VERBA-13, public module): `rusqlite` (`bundled` → FTS5) at `app_data_dir/history.sqlite`, WAL, `secure_delete`, `user_version` migrations (newer version → read-only), external-content FTS5 `trigram` index with triggers (queries < 3 chars fall back to a scan), stable view `history_v1`. `prune` (age/count), `delete`, `clear_all` (removes DB + `-wal`/`-shm` + `history-audio/`), opt-in audio copies deleted explicitly. `HistoryReader::open_read_only` + `default_db_path()` are the contract for external readers (VERBA-14). Only one SQLite stack may exist (`libsqlite3-sys` is `links = "sqlite3"`) |
| `apps/macos/src-tauri/src/history_cmd.rs` | History IPC commands, `frontmost_app_info`, and the `history` window: `open_window` (tray) records the frontmost pid *before* showing it; `history_reinsert` = restore focus → hide → paste (no accessibility / no target / focus not restored → copy only, window stays; pure `reinsert` sequence unit-tested); close (Esc, red button via `on_window_event`) restores focus, then hides. After the hide, failures are reported by a native notification (paste error → copy + notify), never via the hidden WebView. Re-opening from Verba keeps the target (`next_target`); the insert button names it (`history_target_app`). Store commands run off the main thread (`on_store`) |
| `apps/macos/src-tauri/src/paste.rs` | Accessibility permission check and `paste_text`: clipboard write, synthetic ⌘V, previous-clipboard restore |
| `apps/macos/src-tauri/src/audio.rs` | Native microphone capture via `cpal`, written to WAV on a dedicated capture thread |
| `apps/macos/src-tauri/src/hud.rs` | Floating, non-activating HUD window (show/hide/position owned by Rust so it never steals focus) |
| `apps/macos/src-tauri/src/mcp_host.rs` | App-hosted MCP server (VERBA-14): with `mcp.autoStart: true` starts `verba-mcp --http` as a child. Keys go over the child's stdin (never argv/env; env cleared to `PATH`/`HOME`/`XDG_CONFIG_HOME`); the child exits on stdin EOF, so it ends with the app even after a crash. VERBA-44: runs only the bundled files, derived from `current_exe()` (`bundled_paths`): `Contents/MacOS/verba-mcp-node` and `Contents/Resources/verba-mcp/cli.cjs`, staged by `apps/macos/scripts/stage-mcp.sh` in `just macos-build` (esbuild bundle; node thinned and signed with the app identity, Hardened Runtime, only `NodeEntitlements.plist` = `allow-jit` — never the app's `Entitlements.plist`, never dyld/library-validation entitlements) and added via `tauri build --config` (`bundle.macOS.files`, not re-signed by Tauri). `mcp.nodePath`/`mcp.serverPath` are ignored (logged); `just macos-dev` has no bundle and starts no server. Both files must still be owned by the user or root and not writable by others (file and parents; `untrusted_reason`), since they get the keys and Verba's TCC grants. Exit code 3 (port in use) is retried 5× 2 s apart (restart overlap), then given up. Keys are read once per app launch (not per restart). Child stderr → `~/Library/Logs/ch.talent-factory.verba/mcp.log` (0600, key values redacted by verba-mcp, emptied at launch above 1 MB) |
| `apps/macos/src-tauri/src/about.rs` | "Über Verba…" tray entry (VERBA-49): version (`CARGO_PKG_VERSION`, kept equal in `tauri.conf.json`/`package.json` by a test) and build stamp (`VERBA_BUILD_COMMIT`/`VERBA_BUILD_DATE` from `build.rs`: short commit, `+dirty`, `unknown` without git; UTC date; env overrides; release builds always recompute, debug only on HEAD/index change) in the native About panel (`orderFrontStandardAboutPanelWithOptions`). Not Tauri's `PredefinedMenuItem::about` (no menu event, no activation — the accessory app's panel would open behind). Records the frontmost pid, activates Verba, shows the panel, polls its visibility on the main thread and hands focus back when it closes while Verba is still in front, unless a Verba window opened since the panel did (not in the `baseline` of windows visible at open; covers a key form in `main`) or one the user clicked into after the panel had been key is still visible (VERBA-53: windows merely left visible behind the user's app do not count; "focused at close" is no signal since AppKit makes one key when the panel closes, and focus before the panel was key is AppKit restoring an old key window; another app in front with the panel open restarts the count with that app as target); panel/target/watcher state sits under one mutex with a generation counter, so a re-open during the watcher's teardown is not lost. `version_line()` is pure and tested; menu texts are constants for VERBA-50. Calendar math in `build_stamp.rs`, shared with `build.rs` via `#[path]` |
| `apps/macos/src-tauri/src/lib.rs` | App entry point: registers plugins, tray, and Tauri commands |
