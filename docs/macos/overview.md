# Overview & Status

!!! note "Installation"
    The macOS app (version 1.0.0) is stable and in daily use. It ships as a signed, notarized DMG for Apple Silicon on [GitHub Releases](https://github.com/talent-factory/verba/releases) (tags `macos-v…`); building from source with `just macos-build` remains possible (and is the way for Intel Macs) — see [Installation](installation.md).

Verba's macOS app brings the same dictation pipeline as the VS Code extension to the entire operating system: **system-wide dictation into any app — press a hotkey, speak, and Verba pastes clean text wherever your cursor is.** Email, chat, browser forms, notes — anywhere you can paste, you can dictate.

## How it works

1. Press the global hotkey (`Ctrl+Alt+D` by default) to start recording.
2. Speak — a floating HUD near the bottom of the screen shows the current state.
3. Press the hotkey again to stop. Verba transcribes the recording with **Deepgram Nova-3** — or, with the local provider, offline with **whisper.cpp** on your Mac (see [Offline transcription](usage.md#offline-transcription-whispercpp)).
4. The transcript is refined by **Claude** using the template for the target app (your own choice in the tray is the [fallback](usage.md#automatic-template-choice)) (filler-word removal, course-correction handling, voice commands, glossary/expansions — the same post-processing as the VS Code extension).
5. The cleaned text is pasted into the window you were in when you started recording.

See [Usage](usage.md) for the full interaction details and [Configuration](configuration.md) for how to change language, glossary, templates, and more.

## Status

- **Stable**, version 1.0.0, in daily use and actively developed.
- Installed from the signed, notarized DMG (Apple Silicon) or built from source (any Mac, Intel included) (`just macos-build`) — see [Installation](installation.md). For development, `just macos-dev` runs it directly. A tray entry points to newer releases; there is no automatic update.
- Requires macOS 12 or later; Microphone, Input Monitoring and Accessibility permissions, explained by a Getting started window on the first launch (see [Permissions](permissions.md)).

<!-- TODO: add macOS menu-bar / HUD screenshot (images/screenshots/macos-hud.png) -->

## Next Steps

- [Installation](installation.md) — DMG, or build and run from source
- [Usage](usage.md) — hotkey, tray menu, and HUD states
- [Configuration](configuration.md) — `~/.config/verba/config.json`
- [Permissions](permissions.md) — Microphone, Input Monitoring and Accessibility
