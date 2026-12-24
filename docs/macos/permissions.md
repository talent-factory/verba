# Permissions

The macOS app needs three macOS permissions: **Microphone** (to capture your dictation), **Input Monitoring** (for push-to-talk on right ⌘ / right ⌥ and Esc) and **Accessibility** (to paste the result into other apps).

!!! note "Permissions and rebuilds"
    macOS ties these permissions to the app's code signature. The DMG from GitHub Releases keeps them across updates. A self-built `Verba.app` needs a stable signing identity so they survive rebuilds, and a one-time migration from an ad-hoc build — see [Stable signing](installation.md#stable-signing). Switching between the DMG and a source build asks for them once more.

## Getting started window

On the first launch Verba opens a **Getting started** window (VERBA-10) that explains the three permissions, shows whether Input Monitoring and Accessibility are granted (re-checked every two seconds while it is open) and has an **Open Settings** button per permission that opens the matching pane in System Settings. If Input Monitoring is granted while the window is open, it offers **Restart Verba**, because the push-to-talk key listener only sees the new grant after a restart. The microphone has no status there: macOS asks for it on the first recording.

The window only checks passively and never triggers a system prompt. Close it with **Done** or Esc; focus goes back to the app you were working in. It opens by itself only once (a marker file `welcome-shown` in `~/Library/Application Support/ch.talent-factory.verba/`); reopen it from the tray menu (**Erste Schritte…** / **Getting started…**).

## Microphone

Verba captures audio natively via `cpal` (no ffmpeg on macOS). The first time it tries to record, macOS shows the standard TCC microphone-access prompt, using the description declared in `apps/macos/src-tauri/Info.plist`:

> "Verba needs microphone access to record dictation for transcription."

**Without this permission:** recording fails outright — there is no fallback, since dictation is impossible without audio.

If you previously denied the prompt, grant it manually: **System Settings → Privacy & Security → Microphone**, then enable Verba.

## Input Monitoring

Push-to-talk and toggle on right ⌘ / right ⌥, Esc to discard a recording and modifier-only menu shortcuts use a passive keyboard event tap, which macOS allows only with **Input Monitoring**. No keystroke other than Esc ever leaves the tap. While the permission is missing, the tray menu starts with "⚠ Eingabeüberwachung fehlt – Einstellungen öffnen…"; after granting it, restart Verba. `Ctrl+Alt+D` works without it.

## Accessibility

Pasting the cleaned transcript into the window you started in is done via a synthetic ⌘V keystroke (clipboard write + a posted key event), which macOS only allows for processes trusted for **Accessibility**.

Verba checks this passively before every paste with the `has_accessibility_permission` command (wraps `AXIsProcessTrusted()` — a check that never triggers the system's own permission dialog on its own). If the permission is missing:

1. Verba's window is shown with an onboarding message: *"Verba needs Accessibility permission to paste into other apps. Grant it in System Settings, then press the hotkey again to dictate."*
2. An **"Open System Settings"** button calls the `open_accessibility_settings` command, which deep-links straight to **System Settings → Privacy & Security → Accessibility** (`x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility`).
3. The transcript is also shown in the window so it isn't lost while you go grant the permission.
4. Once Accessibility is granted, press the hotkey again — the next dictation pastes normally.

**Without this permission:** transcription still runs, but nothing is pasted anywhere. The transcript always stays visible in Verba's window as a fallback so you can copy it manually.

Verba also uses Accessibility to read which file the editor window in front shows, to find the [project glossary](usage.md#project-glossary) of its repository. Without the permission that is skipped; a herdr pane's repository is still found.

## Summary

| Permission | Used for | Without it |
|------------|----------|------------|
| Microphone | Recording your dictation | Recording fails — no audio can be captured |
| Input Monitoring | Right ⌘ / right ⌥ push-to-talk and toggle, Esc | Those keys do nothing; `Ctrl+Alt+D` still works |
| Accessibility | Bringing the start window to the front and the synthetic ⌘V paste | Nothing gets pasted automatically; the transcript is shown in-app instead |

## Next Steps

- [Usage](usage.md) — the full hotkey and tray-menu flow
- [Configuration](configuration.md) — language, glossary, expansions, templates
