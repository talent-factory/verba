<h1 align="center">Verba</h1>

<p align="center">
  <strong>Verba — developer-grade voice dictation, everywhere you type.</strong>
</p>

<p align="center">
  <a href="https://marketplace.visualstudio.com/items?itemName=talent-factory.verba"><img src="https://img.shields.io/visual-studio-marketplace/v/talent-factory.verba" alt="Visual Studio Marketplace"></a>
  <a href="https://marketplace.visualstudio.com/items?itemName=talent-factory.verba"><img src="https://img.shields.io/visual-studio-marketplace/i/talent-factory.verba" alt="Installs"></a>
  <a href="https://opensource.org/licenses/MIT"><img src="https://img.shields.io/badge/License-MIT-yellow.svg" alt="License: MIT"></a>
  <a href="https://github.com/talent-factory/verba"><img src="https://img.shields.io/badge/platform-macOS%20%7C%20Linux%20%7C%20Windows-blue" alt="Platform"></a>
  <img src="https://img.shields.io/badge/macOS%20app-1.0.0-blue" alt="macOS app: 1.0.0">
</p>

<p align="center">
  Speak instead of type. Verba records your voice, transcribes it with <strong>Deepgram Nova-3</strong>, and refines it with <strong>Claude</strong> — <strong>system-wide across macOS</strong> or <strong>deep inside VS Code</strong>. Bring your own keys, keep your data.
</p>

---

## Why Verba

- **Bring Your Own Key** -- your own Deepgram + Anthropic keys; no subscription.
- **Privacy & data control** -- keys in the OS keystore; optional fully offline transcription (whisper.cpp); your audio and text are never routed through us.
- **Developer- & code-aware** -- code-aware templates, Claude Code prompt generation, commit messages, JavaDoc, and deep VS Code integration.
- **Everywhere** -- the same dictation intelligence in your editor *and* across your whole Mac.

## Two ways to use Verba

### VS Code Extension

*Dictate into your editor and terminal, with code-aware AI templates.*

The shipped flagship, available today on the VS Code Marketplace:

```
ext install talent-factory.verba
```

Or search for "Verba" in the VS Code Extensions sidebar.

Full guide: [VS Code Installation](docs/vscode/installation.md)

### macOS App

*System-wide dictation into any app — press a hotkey, speak, and Verba pastes clean text wherever your cursor is.*

**Stable (1.0.0).** Download the signed, notarized DMG for Apple Silicon (`*_aarch64.dmg`) from [GitHub Releases](https://github.com/talent-factory/verba/releases) (tags `macos-v…`), drag Verba to Applications and start it; a Getting started window explains the permissions on the first launch. On an Intel Mac, or to build it from source instead, set your Apple Development signing identity (`APPLE_SIGNING_IDENTITY` or the git-ignored `apps/macos/.signing-identity`) and run `just macos-build` — a stable signature keeps macOS permissions and Keychain access across rebuilds (see [Stable signing](docs/macos/installation.md#stable-signing)). For development, `just macos-dev` (or `npm run tauri dev` from `apps/macos`) runs it directly.

<!-- TODO: add macOS menu-bar / HUD screenshot (images/screenshots/macos-hud.png) -->

Full guide: [macOS Installation](docs/macos/installation.md)

### MCP server (for AI agents)

*Let Claude Code and other MCP clients transcribe audio files with your templates and glossary, and (opt-in) search your macOS dictation history.*

`verba-mcp` (`packages/mcp`) runs on stdio or on `127.0.0.1` over HTTP with a bearer token, and can be started by the macOS app. It reads your keys but never stores them.

```bash
just mcp-compile
claude mcp add verba -- node /path/to/verba/packages/mcp/dist/cli.js
```

Full guide: [MCP Server](docs/mcp-server.md) — with the macOS app's quick start, worked examples (voice memo → ticket, meeting summary, project glossary, history search) and troubleshooting in [Examples](docs/mcp-server.md#examples).

## Features

<p align="center">
  <img src="images/screenshots/dictation-workflow.gif" alt="Verba Dictation Workflow (VS Code)" width="800">
</p>

### Core dictation intelligence (both surfaces)

- **Streaming Post-Processing** -- Claude cleans up your transcript in real time as it streams back.
- **Course Correction** -- self-corrections in speech are detected and removed automatically. Say "let's meet tomorrow, no wait, on Friday at ten" and only "let's meet on Friday at ten" is kept.
- **Voice Commands** -- spoken formatting commands like "new paragraph", "comma", "bullet point" are converted to actual formatting, in any language.
- **Glossary/Dictionary** -- define terms that must be preserved exactly during transcription and cleanup (e.g. "Visual Studio Code", "Kubernetes").
- **Text Expansions** -- user-defined abbreviations are expanded during post-processing.
- **Prompt Templates** -- template-driven post-processing (Free Text, Commit Message, JavaDoc, Markdown, E-Mail, and more), freely configurable with your own prompts.

### VS Code

- **Editor & Terminal Insertion** -- `Cmd+Alt+V` (Mac) / `Ctrl+Alt+V` (Windows/Linux) starts and stops recording; text is inserted contextually in the editor or the integrated terminal.
- **Multi-Cursor / Selection-Aware Dictation** -- dictated text replaces a selection, fills every cursor position, or is passed to Claude as context for the transformation.
- **Dictation History & Full-Text Search** -- every dictation is saved locally and searchable across raw transcript and cleaned text; re-insert or copy past results.
- **Continuous Dictation** -- longer sessions via Deepgram Nova-3 WebSocket streaming with automatic pause segmentation (`Cmd+Shift+Alt+D`).
- **Offline Transcription** -- transcribe fully locally with [whisper.cpp](https://github.com/ggml-org/whisper.cpp): zero API cost, audio never leaves your machine. Continuous dictation needs Deepgram and is not available in this mode.
- **File-Type-Aware Templates** -- the right template (e.g. JavaDoc for Java/Kotlin) is selected automatically from the active editor's language.

### macOS

- **System-wide Global Hotkey** -- `Ctrl+Alt+D` toggles microphone capture from any app.
- **Push-to-Talk and Toggle** -- hold **right-Command** to insert, or **right-Option** to insert *and* submit; release to deliver. Switch the tray's **Aktivierung** menu to *Toggle* (tap to start, tap again to stop) or *Beide* (hold = push-to-talk, short tap = toggle); **Esc** discards a running recording.
- **Agent-Native Delivery** -- the terminal agent pane you started in (e.g. a herdr-managed Claude Code session) gets the cleaned text typed straight in -- no Accessibility permission needed -- while every other app falls back to the clipboard paste. The right template is picked automatically from that surface (agent / terminal / editor).
- **Paste Where You Started** -- the cleaned text is pasted into the window you started recording in, even if you have switched apps since; the previous clipboard content is restored afterwards.
- **Menu-Bar Configuration & Template Picker** -- switch transcription provider, cleanup language, and active template straight from the tray menu.
- **HUD Working Visualization** -- a non-activating, click-through pill shows idle/recording/transcribing/processing state.
- **Keychain-Backed Keys** -- Deepgram and Anthropic keys are stored in the macOS Keychain.

## Prerequisites

- [ffmpeg](https://ffmpeg.org/) -- required for the VS Code extension's microphone recording (the macOS app captures audio natively via `cpal` and does not need ffmpeg)
- Deepgram API Key (Nova-3 transcription), shared by both surfaces -- *or* [whisper.cpp](https://github.com/ggml-org/whisper.cpp) for offline transcription (VS Code: whisper-cpp CLI; macOS: built into the app)
- Anthropic API Key (Claude post-processing), shared by both surfaces

### Installing ffmpeg

**macOS:**
```bash
brew install ffmpeg
```

**Linux (Debian/Ubuntu):**
```bash
sudo apt install ffmpeg
```

**Linux (Fedora):**
```bash
sudo dnf install ffmpeg
```

**Windows:**

Download from [ffmpeg.org](https://ffmpeg.org/download.html) and add to PATH, or via [Chocolatey](https://chocolatey.org/):
```powershell
choco install ffmpeg
```

### Platform-Specific Notes (VS Code)

| Platform | Audio Backend | Microphone Selection |
|----------|--------------|---------------------|
| macOS | AVFoundation | Configurable via `verba.audioDevice` or Quick Pick |
| Linux | PulseAudio | Configurable via `verba.audioDevice` or Quick Pick |
| Windows | DirectShow | Configurable via `verba.audioDevice` or Quick Pick |

On all platforms, you can select the microphone anytime with the command `Verba: Select Audio Device` or by setting `verba.audioDevice` in Settings. Without configuration, the system default microphone is used.

**Linux:** PulseAudio must be running (default on Ubuntu, Fedora, and most desktop distributions).

**Windows:** On first use, a Quick Pick dialog lets you select the microphone. Verba detects devices via ffmpeg (v7 and v8+ formats) with a PowerShell fallback.

<p align="center">
  <img src="images/screenshots/audio-device-selection.png" alt="Audio Device Selection" width="600">
</p>

## Get started

- **VS Code:** press `Cmd+Alt+V` / `Ctrl+Alt+V`, pick a template on first use, speak, then press the shortcut again -- the result appears where your cursor was when you started. Full walkthrough: [VS Code Quick Start](docs/vscode/quickstart.md).
- **macOS:** install the DMG from [GitHub Releases](https://github.com/talent-factory/verba/releases) (or build from source with `just macos-build`), then press `Ctrl+Alt+D` anywhere to start dictating -- Verba pastes the cleaned text into the window you started in. Full walkthrough: [macOS Installation](docs/macos/installation.md).

## Configuration

**VS Code** reads templates, glossary, and expansions from `settings.json`, with project-specific overrides in `.verba-glossary.json` and `.verba-expansions.json` -- see the [VS Code Configuration guide](docs/vscode/configuration.md). **macOS** uses a single config file at `~/.config/verba/config.json` (XDG), editable via the tray menu or directly, plus the `.verba-glossary.json` of the repository you dictate into -- see the [macOS Configuration guide](docs/macos/configuration.md).

## Architecture

```
                          @verba/core
        (pipeline · cleanup · Deepgram provider · config schema)
                       /                        \
          VS Code Extension                macOS App
          (Electron / Node.js)               (Tauri / Rust)
```

Both hosts wrap the same dictation pipeline (record → transcribe → Claude post-process → insert/paste) around platform-specific adapters. Full breakdown: [Architecture](docs/development/architecture.md).

## Documentation

Full documentation site: [talent-factory.github.io/verba](https://talent-factory.github.io/verba/) -- or browse the [`docs/`](docs) directory directly.

## Contributing

Found a bug or have a feature request? [Open an issue](https://github.com/talent-factory/verba/issues). For local development setup (monorepo layout, build commands), see [Contributing](docs/development/contributing.md).

## License

[MIT](LICENSE)
