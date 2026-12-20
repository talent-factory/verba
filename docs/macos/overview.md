# Overview & Status

!!! note "Installation from source"
    The macOS app (version 1.0.0) is stable and in daily use. There is no notarized `.dmg` yet: you install it by building it from source with `just macos-build` — see [Installation](installation.md).

Verba's macOS app brings the same dictation pipeline as the VS Code extension to the entire operating system: **system-wide dictation into any app — press a hotkey, speak, and Verba pastes clean text wherever your cursor is.** Email, chat, browser forms, notes — anywhere you can paste, you can dictate.

## How it works

1. Press the global hotkey (`Ctrl+Alt+D` by default) to start recording.
2. Speak — a floating HUD near the bottom of the screen shows the current state.
3. Press the hotkey again to stop. Verba transcribes the recording with **Deepgram Nova-3** — or, with the local provider, offline with **whisper.cpp** on your Mac (see [Offline transcription](usage.md#offline-transcription-whispercpp)).
4. The transcript is refined by **Claude** using your active template (filler-word removal, course-correction handling, voice commands, glossary/expansions — the same post-processing as the VS Code extension).
5. The cleaned text is pasted into whichever app is currently frontmost.

See [Usage](usage.md) for the full interaction details and [Configuration](configuration.md) for how to change language, glossary, templates, and more.

## Status

- **Stable**, version 1.0.0, in daily use and actively developed.
- Installed by building from source (`just macos-build`); no notarized `.dmg` is published yet — see [Installation](installation.md). For development, `just macos-dev` runs it directly.
- Requires macOS; Microphone and Accessibility permissions (see [Permissions](permissions.md)).

<!-- TODO: add macOS menu-bar / HUD screenshot (images/screenshots/macos-hud.png) -->

## Next Steps

- [Installation](installation.md) — build and run from source
- [Usage](usage.md) — hotkey, tray menu, and HUD states
- [Configuration](configuration.md) — `~/.config/verba/config.json`
- [Permissions](permissions.md) — Microphone and Accessibility
