# Usage

Verba runs as a **menu-bar accessory app** — it has no Dock icon and no visible main window during normal use. You interact with it through the global hotkey, the menu-bar tray icon, and a small floating HUD.

## Dictating

1. Press **`Ctrl+Alt+D`** anywhere on the system to start recording (this is the default hotkey; it isn't yet user-configurable).
2. Speak. The HUD near the bottom of the screen shows "Recording…".
3. Press **`Ctrl+Alt+D`** again to stop. The HUD updates through "Transcribing…" and "Processing…" while Deepgram transcribes the audio and Claude cleans it up using your active template.
4. The cleaned text is pasted automatically into the app that is frontmost when the text is ready — normally the app you were in when you stopped recording (via clipboard + synthetic ⌘V — see [Permissions](permissions.md)). If Verba has to ask for an API key mid-dictation, it hands focus back to the app that was frontmost when you stopped recording before pasting; if that fails, the transcript is shown in Verba's window instead.

A hotkey press while idle starts recording; a press while recording stops and processes it; presses while transcribing or processing are ignored so a stray double-press can't interrupt a run already in flight.

A successful dictation shows no macOS notification banner: the HUD is the feedback. Banners appear only when you have to do something, e.g. a blocked paste (press ⌘V), a missing Enter, skipped cleanup or an error.

If Verba can't paste (e.g. Accessibility permission not yet granted, or the paste itself fails), the transcript is shown in Verba's window instead so you never lose it.

## Push-to-Talk and Toggle (right ⌘ / right ⌥)

Besides `Ctrl+Alt+D`, the **right Command** key (insert) and the **right Option** key (insert *and* submit — the Enter is only sent to agent panes) start a dictation. How they behave is set by the **Aktivierung** tray submenu (`activation.mode`):

| Mode | Hold the key | Tap the key |
|------|--------------|-------------|
| **Push-to-Talk (halten)** — `push-to-talk`, default | Records while held (after `activation.holdThresholdMs`, 200 ms); release delivers with the held key's intent | Nothing |
| **Toggle (antippen)** — `toggle` | Same as a tap: counts on release | First tap starts, the next tap stops |
| **Beide (halten oder antippen)** — `both` | Push-to-talk | A short tap starts, the next tap stops |

- **The stop key decides** for a toggle recording: stop it with right ⌘ to insert, with right ⌥ to insert and submit. (For push-to-talk the held key decides.) On a surface that is not an agent pane (Notes, an editor, a browser field) "submit" only inserts — no Enter is sent — and the HUD shows "Eingefügt, nicht gesendet" / "Inserted, not sent".
- **Only a clean tap toggles.** A press counts as a tap only if no other key, modifier, mouse button, drag or scroll is involved while it is down — so right-⌘ + C, right-⌘ + Tab, a ⌘-click or ⌘-scroll zoom never start or stop a recording, and neither does the right ⌥ you press as part of `Ctrl+Alt+D`. A tap is recognised on release, and only if the press began while Verba was idle (not while it was still transcribing or processing). Trackpad gestures such as pinch-zoom are not seen by Verba and do not count as a shortcut. Such a shortcut also never starts a push-to-talk recording, even if the key is held past the threshold before the other key is pressed; once a push-to-talk recording runs, a shortcut doesn't end it — releasing the key does.
- **`Ctrl+Alt+D` works in every mode** and stops any recording. A recording started with it can also be stopped with a clean tap.
- **Esc discards the running recording** in every mode (held, toggled or started with `Ctrl+Alt+D`): nothing is transcribed, cleaned, pasted or stored, and the HUD shows "Aufnahme verworfen". It has no effect while idle or once the recording has stopped (transcribing/processing). Verba only *listens* to the keyboard, so the Esc also reaches the app in front, which may close a dialog or leave a mode there.
- **Switching apps while recording:** the text goes to the app that is in front when you **stop** the recording (as with push-to-talk and the hotkey). Switch apps with right-⌘ + Tab freely — that chord doesn't stop a toggle recording.
- **Secure Input** (password fields, Terminal's *Secure Keyboard Entry*): macOS then hides keystrokes from Verba, so a chord can't be told from a tap. A tap therefore neither *starts* nor *stops* a toggle recording if Secure Input was on at any point while the key was down (otherwise right-⌘ + V in a password field or a terminal with Secure Keyboard Entry would end it); Esc may not reach Verba there — use `Ctrl+Alt+D` to stop instead, or tap once Secure Input is off. Push-to-talk holds work as usual.

## The Tray Menu

Click the Verba icon in the menu bar to open the tray menu — or press **⌃ Control + ⌥ Option + M**, which opens the same menu from the keyboard. Use the arrow keys and Return to pick an entry, Esc to close it.

- **While recording** the menu opens as well; the recording keeps running. Esc that closes the menu — opened with the shortcut or by clicking the icon — only closes it and does not discard the recording (to discard it, press Esc again once the menu is closed). Text of a recording that finishes while a menu opened with the shortcut is open is pasted once you close it — unless another window is in front then (e.g. one a menu entry opened): the text stays on the clipboard, press ⌘V. (For a menu opened by *clicking* the icon, the paste is not held back yet.)
- **Push-to-talk first:** if you hold right ⌘ / right ⌥ *alone* longer than the push-to-talk threshold (`activation.holdThresholdMs`, 200 ms) and then press the shortcut, a push-to-talk recording may already run — the menu stays closed (its paste would otherwise land in the menu). Not in `toggle` mode, which never records on a hold.
- **Pressing the shortcut again while the menu is open** (also one opened by clicking) does not open it a second time.
- **If the shortcut cannot be registered** (for example because it is already taken), Verba shows a warning and the shortcut stays inactive; pick another one.
- **Change or switch it off** with `shortcuts.openMenu` in `~/.config/verba/config.json` — another classic shortcut (`"Ctrl+Alt+K"`, `"Cmd+Alt+M"`), a modifier-only combination (`"Ctrl+Alt+Cmd"`) or `null` to switch it off. See [Configuration](configuration.md).
- **Modifier-only combinations** such as `"Ctrl+Alt+Cmd"` open the menu on release, and only for a clean press: all modifiers down together, no other key, modifier (Shift, Fn), mouse button, drag or scroll — so ⌃⌥⌘ + X normally doesn't open it — and never under Secure Input. Exception: a global hotkey another app registered (e.g. a window manager's ⌃⌥⌘ + arrow) may hide its key from Verba and then open the menu too; use a classic shortcut in that case. Right ⌘ / right ⌥ in such a combination never start or stop a toggle recording.

| Item | Purpose |
|------|---------|
| **Transkriptionssprache** | Language passed to Deepgram for transcription |
| **Cleanup-Sprache (Claude)** | Language Claude uses for post-processing |
| **Provider** | Transcription provider (currently Deepgram; a local whisper.cpp option is listed but disabled — not yet wired on macOS) |
| **Vorlage** | Template picker — choose the active post-processing template |
| **Aktivierung** | How right ⌘ / right ⌥ start a dictation: push-to-talk, toggle or both (sets `activation.mode`, applies at once — see [above](#push-to-talk-and-toggle-right-right)) |
| **Sprache der Oberfläche** | Language of Verba's own interface: *Systemsprache* (follows macOS), *Deutsch* or *English* (sets `uiLanguage`, applies at once — see [below](#interface-language)) |
| **Historie öffnen…** | Opens the dictation history: search as you type, Enter copies the selected entry, ⌘Enter pastes it into the app that was in front when the window opened, Esc closes it. Entries can be deleted one by one or all at once |
| **Audio in Historie speichern** | Also keep each recording's audio in the history (off by default; sets `history.saveAudio`) |
| **Kosten: Session $x · Monat $y** | Info line (not clickable): estimated API costs since Verba started and in the current calendar month, updated after every dictation — see [Costs](#costs) |
| **Kostenübersicht…** | Opens the cost overview: one card per model, a Session/Monat switch, the total and "Zurücksetzen…" |
| **Konfiguration öffnen…** | Opens `~/.config/verba/config.json` in your default editor (creating it if it doesn't exist) |
| **Konfiguration neu laden** | Reloads the config file and re-applies it live, without restarting the app |
| **Über Verba…** | Shows the macOS About panel: version and build stamp, e.g. "Version 1.0.0 (b44819c, 2026-12-20)", a note that the app was built from source and is not notarized by Apple, and a link to the repository. Close it with the red button or ⌘W; focus then goes back to the app you were working in (see below) |
| **Verba beenden** | Quits the app |

**Version and build stamp.** The stamp is the short Git commit the app was built from and the build date (UTC). `+dirty` after the commit means the build contained uncommitted changes to tracked files; `unknown` means it was built without Git (e.g. from a source tarball). `just macos-build` recomputes the stamp on every build; a `just macos-dev` binary only updates it on a new commit or `git add`, so its date and `+dirty` can be stale. To set it explicitly, build with `VERBA_BUILD_COMMIT` / `VERBA_BUILD_DATE` in the environment. The same line is printed to stderr at startup (`[Verba] Verba 1.0.0 (…)`). Quote it when reporting a bug.

**Focus.** "Über Verba…" brings Verba to the front so the panel is visible. When you close the panel while Verba is still in front, the app you opened it from gets focus back, so the next dictation is pasted there. A Verba window left open behind that app (history, cost overview, a transcript) does not change this. Focus stays in Verba if you opened the panel from a Verba window, or if, while the panel was open, you clicked into another Verba window or opened one (an API-key prompt counts too) and it is still on screen. If you switch to another app while the panel stays open, that app gets focus back later, and windows left behind it do not count. Close the panel before you dictate: while it is in front, the paste goes to Verba, not to your app (the text is still in the [history](#the-tray-menu)).

### Interface language

Verba's own texts — tray menu and tooltip, HUD, notifications, the history and cost windows, the API key prompt and window titles — come in German or English. By default (`uiLanguage: "auto"`, tray: *Systemsprache* / *System Language*) Verba follows the macOS system language: German if the first language under System Settings → General → Language & Region is German, otherwise English. Pick *Deutsch* or *English* in **Sprache der Oberfläche** (**Interface Language**) to fix it; the menu, the tray tooltip and open windows switch at once, the HUD at the next dictation. The labels in the table above are the German ones (in English: *Transcription Language*, *Cleanup Language (Claude)*, *Template*, *Activation*, *Open History…*, *Cost Overview…*, *Open Configuration…*, *About Verba…*, *Quit Verba* — in German *Verba beenden* — and so on). The interface language does not change what you dictate: transcription and cleanup languages, templates and Claude's output are set separately. Log output (stderr) stays English.

Changing a setting in the tray menu writes it straight to `~/.config/verba/config.json` and reloads it — see [Configuration](configuration.md) for the full schema if you'd rather edit the file directly.

## Costs

Verba records what each dictation costs with your own API keys: Deepgram by the length of the recording it sent (also when no speech was found — Deepgram bills that call too), Claude by the tokens of the cleanup call. A recording you discard with Esc is never sent and costs nothing; a failed or cancelled call is not counted.

- **Session** = since Verba was started; **Monat** = the current calendar month (local time). The tray line shows both; "Kostenübersicht…" breaks them down per model (audio minutes, tokens in/out).
- The figures are **estimates** from the list prices in `@verba/core` (the window names the date of those prices). Your provider's bill is authoritative — prices change, and rounding or minimums may differ.
- **Zurücksetzen…** deletes all recorded costs (this session and all months) after a confirmation.
- Close the window with Esc or the red button; the app you were working in gets focus back (unless another Verba window has keyboard focus or the About panel is open; a Verba window merely left open behind other apps does not count). Nothing is pasted from this window.
- The records are stored for six months in `~/Library/Application Support/ch.talent-factory.verba/store.json`. If that file is ever corrupt, Verba moves it aside to `store.json.corrupt-<timestamp>`, notifies you and starts a fresh record instead of silently discarding it.

## The HUD

A small, non-focusable pill appears near the bottom of the screen whenever Verba is recording, transcribing, or processing, and hides again once idle. A held push-to-talk recording shows "Aufnahme …"; a recording that runs on its own (toggle tap or `Ctrl+Alt+D`) shows "Aufnahme · Tippen stoppt", and the tray tooltip adds that Esc discards it. It never steals keyboard focus (so your synthetic-paste target stays correct) and never intercepts clicks. The menu-bar icon and tooltip mirror the same state.

## Next Steps

- [Configuration](configuration.md) — full config schema and templates
- [Permissions](permissions.md) — what Microphone and Accessibility are used for
