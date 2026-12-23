# Usage

Verba runs as a **menu-bar accessory app** — it has no Dock icon and no visible main window during normal use. You interact with it through the global hotkey, the menu-bar tray icon, and a small floating HUD.

## Dictating

1. Press **`Ctrl+Alt+D`** anywhere on the system to start recording (this is the default hotkey; it isn't yet user-configurable).
2. Speak. The HUD near the bottom of the screen shows "Recording…".
3. Press **`Ctrl+Alt+D`** again to stop. The HUD updates through "Transcribing…" and "Processing…" while Deepgram transcribes the audio and Claude cleans it up using the template for the target app (see [Automatic template choice](#automatic-template-choice)).
4. The cleaned text is pasted into the window you were in when you **started** recording, whatever is in front by then (via clipboard + synthetic ⌘V — see [Permissions](permissions.md) and [Where the text goes](#where-the-text-goes)). If Verba has to ask for an API key mid-dictation, it hands focus back to the app that was frontmost when you stopped recording before pasting; if that fails, the transcript is shown in Verba's window instead.

A hotkey press while idle starts recording; a press while recording stops and processes it; presses while transcribing or processing are ignored so a stray double-press can't interrupt a run already in flight.

A successful dictation shows no macOS notification banner: the HUD is the feedback. Banners appear only when you have to do something, e.g. a blocked paste (press ⌘V), a missing Enter, skipped cleanup or an error.

If Verba can't paste (e.g. Accessibility permission not yet granted, or the paste itself fails), the transcript is shown in Verba's window instead so you never lose it. You can close that window; Verba keeps running and the app you came from gets focus back.

### Where the text goes

The target is fixed when the recording starts: the app, its focused window and, in herdr, the agent pane. You can switch to something else while you speak or while the text is being prepared.

- **Still in front:** the text is pasted as usual.
- **Another app or window in front:** Verba brings the start window to the front, pastes, and brings your current app back. This interrupts you for a moment; keys you press in it go to the start window.
- **herdr agent pane:** the text goes straight into the pane, without switching apps or panes.
- **Clipboard instead:** if the start window is closed or doesn't come to the front, another herdr pane is in front (or herdr doesn't answer), or Verba itself was in front at the start, nothing is pasted. The text stays on the clipboard, with a notice, and is in the history. With Secure Input on it also stays on the clipboard, but without a history entry.
- **Insert and submit:** Enter is sent only if Verba can confirm that the agent is still running there; otherwise the text is inserted and you press Enter yourself.
- **Limits:** Verba knows the window, not the tab, text field or cursor position in it. If you switch the browser tab or click elsewhere in the same window, the text goes there. If an app doesn't report its window, only the app counts. In a herdr session other than the default one, Verba doesn't know the pane, so it never sends Enter there.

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
- **Switching apps while recording:** the text still goes where you **started** (see [Where the text goes](#where-the-text-goes)). Switch apps with right-⌘ + Tab freely — that chord doesn't stop a toggle recording.
- **Secure Input** (password fields, Terminal's *Secure Keyboard Entry*): macOS then hides keystrokes from Verba, so a chord can't be told from a tap. A tap therefore neither *starts* nor *stops* a toggle recording if Secure Input was on at any point while the key was down (otherwise right-⌘ + V in a password field or a terminal with Secure Keyboard Entry would end it); Esc may not reach Verba there — use `Ctrl+Alt+D` to stop instead, or tap once Secure Input is off. Push-to-talk holds work as usual.

## The Tray Menu

Click the Verba icon in the menu bar to open the tray menu — or press **⌃ Control + ⌥ Option + M**, which opens the same menu from the keyboard. Use the arrow keys and Return to pick an entry, Esc to close it.

- **While recording** the menu opens as well; the recording keeps running. Esc that closes the menu — opened with the shortcut or by clicking the icon — only closes it and does not discard the recording (to discard it, press Esc again once the menu is closed). Text of a recording that finishes while the menu is open — opened with the shortcut or by clicking the icon — is pasted once you close it. If the menu stays open for more than 60 seconds, the text stays on the clipboard, press ⌘V.
- **Push-to-talk first:** if you hold right ⌘ / right ⌥ *alone* longer than the push-to-talk threshold (`activation.holdThresholdMs`, 200 ms) and then press the shortcut, a push-to-talk recording may already run — the menu stays closed (its paste would otherwise land in the menu). Not in `toggle` mode, which never records on a hold.
- **Pressing the shortcut again while the menu is open** (also one opened by clicking) does not open it a second time.
- **If the shortcut cannot be registered** (for example because it is already taken), Verba shows a warning and the shortcut stays inactive; pick another one.
- **Change or switch it off** with `shortcuts.openMenu` in `~/.config/verba/config.json` — another classic shortcut (`"Ctrl+Alt+K"`, `"Cmd+Alt+M"`), a modifier-only combination (`"Ctrl+Alt+Cmd"`) or `null` to switch it off. See [Configuration](configuration.md).
- **Modifier-only combinations** such as `"Ctrl+Alt+Cmd"` open the menu on release, and only for a clean press: all modifiers down together, no other key, modifier (Shift, Fn), mouse button, drag or scroll — so ⌃⌥⌘ + X normally doesn't open it — and never under Secure Input. Exception: a global hotkey another app registered (e.g. a window manager's ⌃⌥⌘ + arrow) may hide its key from Verba and then open the menu too; use a classic shortcut in that case. Right ⌘ / right ⌥ in such a combination never start or stop a toggle recording.

| Item | Purpose |
|------|---------|
| **Durchgehendes Diktat starten (⌃⌥⇧D)** | Starts a continuous dictation; while one runs, the entry reads **… beenden** and stops it (see [Continuous dictation](#continuous-dictation)) |
| **Mikrofon** | Input device to record from: *Systemstandard* (the macOS default input) or one of the connected microphones, by name (sets `audioDevice`; the next recording uses it, also a continuous dictation). A chosen microphone that is not connected stays in the list as *… (nicht verbunden)*: Verba then records from the system default, the entry reads **Mikrofon ⚠** and a notification says so once (again after the microphone was back). The list follows microphones being plugged in or removed within a few seconds; if macOS cannot list the devices, the submenu says *Geräteliste nicht verfügbar* and recordings use the system default |
| **Transkriptionssprache** | Language passed to Deepgram for transcription |
| **Cleanup-Sprache (Claude)** | Language Claude uses for post-processing |
| **Provider** | Transcription provider: *Deepgram* (cloud) or *Lokal – whisper.cpp* (offline, on this Mac — see [Offline transcription](#offline-transcription-whispercpp)) |
| **Lokales Modell: …** | The whisper model for local transcription, each marked *geladen* / *nicht geladen*, plus **⬇ „…“ herunterladen** for the selected one; while it downloads the entry shows the progress (click to cancel) |
| **Bereinigung** | Cleanup provider: *Claude* (default) or *Lokal – Ollama (vereinfacht)* (on this Mac — see [Local cleanup](#local-cleanup-ollama)); the info line below shows the local model. While the local cleanup is selected the entry reads **Bereinigung: lokal (vereinfacht)** |
| **Vorlage** | Template picker — choose the post-processing template that applies when none is [chosen automatically](#automatic-template-choice) |
| **Aktivierung** | How right ⌘ / right ⌥ start a dictation: push-to-talk, toggle or both (sets `activation.mode`, applies at once — see [above](#push-to-talk-and-toggle-right-right)) |
| **Sprache der Oberfläche** | Language of Verba's own interface: *Systemsprache* (follows macOS), *Deutsch* or *English* (sets `uiLanguage`, applies at once — see [below](#interface-language)) |
| **Historie öffnen…** | Opens the dictation history: search as you type, Enter copies the selected entry, ⌘Enter pastes it into the app that was in front when the window opened, Esc closes it. Entries can be deleted one by one or all at once |
| **Letztes Diktat einfügen** | Pastes the last dictation again into the app that was in front when the menu opened — like ⌃⌥V, see [below](#pasting-the-last-dictation-again) |
| **Audio in Historie speichern** | Also keep each recording's audio in the history (off by default; sets `history.saveAudio`) |
| **Kosten: Session $x · Monat $y** | Info line (not clickable): estimated API costs since Verba started and in the current calendar month, updated after every dictation — see [Costs](#costs) |
| **Kostenübersicht…** | Opens the cost overview: one card per model, a Session/Monat switch, the total and "Zurücksetzen…" |
| **API-Keys verwalten…** | Shows the Deepgram and Anthropic keys masked, and lets you replace or delete them — see [API keys](#api-keys) |
| **Konfiguration öffnen…** | Opens `~/.config/verba/config.json` in your default editor (creating it if it doesn't exist) |
| **Konfiguration neu laden** | Reloads the config file and re-applies it live, without restarting the app |
| **Update verfügbar: x.y.z – herunterladen…** | Only when a newer `macos-v…` release exists on GitHub (checked once a day; `updates.check: false` switches it off): opens the release page to download the new DMG. Verba never downloads or installs anything itself |
| **Erste Schritte…** | Opens the Getting started window: what Microphone, Input Monitoring and Accessibility are for, which are granted, and buttons to the System Settings panes — see [Permissions](permissions.md#getting-started-window) |
| **Über Verba…** | Shows the macOS About panel: version and build stamp, e.g. "Version 1.0.0 (b44819c, 2026-12-20)", a note whether it was built from source (not notarized by Apple) or is the signed, notarized DMG, and a link to the repository. Close it with the red button or ⌘W; focus then goes back to the app you were working in (see below) |
| **Verba beenden** | Quits the app |

**Version and build stamp.** The stamp is the short Git commit the app was built from and the build date (UTC). `+dirty` after the commit means the build contained uncommitted changes to tracked files; `unknown` means it was built without Git (e.g. from a source tarball). `just macos-build` recomputes the stamp on every build; a `just macos-dev` binary only updates it on a new commit or `git add`, so its date and `+dirty` can be stale. To set it explicitly, build with `VERBA_BUILD_COMMIT` / `VERBA_BUILD_DATE` in the environment. The same line is printed to stderr at startup (`[Verba] Verba 1.0.0 (…)`). Quote it when reporting a bug.

**Focus.** "Über Verba…" brings Verba to the front so the panel is visible. When you close the panel while Verba is still in front, the app you opened it from gets focus back, so the next dictation is pasted there. A Verba window left open behind that app (history, cost overview, a transcript) does not change this. Focus stays in Verba if you opened the panel from a Verba window, or if, while the panel was open, you clicked into another Verba window or opened one (an API-key prompt counts too) and it is still on screen. If you switch to another app while the panel stays open, that app gets focus back later, and windows left behind it do not count. Close the panel before you dictate: while it is in front, the paste goes to Verba, not to your app (the text is still in the [history](#the-tray-menu)).

### Interface language

Verba's own texts — tray menu and tooltip, HUD, notifications, the history and cost windows, the API key prompt and window titles — come in German or English. By default (`uiLanguage: "auto"`, tray: *Systemsprache* / *System Language*) Verba follows the macOS system language: German if the first language under System Settings → General → Language & Region is German, otherwise English. Pick *Deutsch* or *English* in **Sprache der Oberfläche** (**Interface Language**) to fix it; the menu, the tray tooltip and open windows switch at once, the HUD at the next dictation. The labels in the table above are the German ones (in English: *Transcription Language*, *Cleanup Language (Claude)*, *Template*, *Activation*, *Open History…*, *Cost Overview…*, *Open Configuration…*, *About Verba…*, *Quit Verba* — in German *Verba beenden* — and so on). The interface language does not change what you dictate: transcription and cleanup languages, templates and Claude's output are set separately. Log output (stderr) stays English.

Changing a setting in the tray menu writes it straight to `~/.config/verba/config.json` and reloads it — see [Configuration](configuration.md) for the full schema if you'd rather edit the file directly.

## Automatic template choice

Verba picks the template by where you dictate; the one you chose under **Vorlage** is the fallback. The first rule that matches wins:

| Target | Template |
|--------|----------|
| Agent pane (a terminal from `terminalApps` with herdr or an agent in the window title) | *Agent Instruction* |
| Anywhere else, while a template that works on selected text (*Transform Selection*) is chosen under **Vorlage** | that template |
| Editor from `editorApps` (VS Code, Cursor, Zed by default) with a file open | the first template whose `fileTypes` contain the file's type: `.java`, `.kt` → *JavaDoc*, `.md` → *Markdown* |
| Apple Mail, Outlook, Spark, Proton Mail | *E-Mail* |
| Everything else, or the template is not in your `templates` | the one chosen under **Vorlage** |

- **You see the choice:** while recording, the HUD names the template ("Aufnahme · E-Mail", or "E-Mail · Tippen stoppt" for a recording that runs on its own; long names are cut), and the tray tooltip shows the full name until the dictation is done. The checkmark under **Vorlage** stays on your own choice.
- **Switching apps while recording** changes nothing: the template belongs to the window you started in, like the text.
- **File type:** Verba reads only the title and document path of the editor window, keeps only the file extension, and neither stores, logs nor sends the title. Under Secure Input the editor window is not read. An editor's built-in terminal or chat panel still counts as the open file. For another editor, add its bundle ID to `editorApps`.
- **Continuous dictation** only uses the agent rule: *E-Mail* or *JavaDoc* would wrap every single sentence.
- **Switch it off** with `"autoSelectTemplate": false` in `config.json`; then the template under **Vorlage** always applies, also in agent panes.

## Working on selected text

Select text in any app, dictate, and the result replaces the selection — like selection-aware dictation in VS Code. **Off by default**; switch it on in `config.json`:

```json
{ "cleanup": { "selectionContext": true } }
```

Then choose **Transform Selection** under **Vorlage**, select a paragraph, and dictate what should happen to it: "translate this into English", "shorten this to one sentence". The template stays chosen, in mail apps and for every file type too (not in agent panes), until you pick another one.

- **Other templates** see the selected text as well, and their result **replaces it**: *JavaDoc* returns only the comment, so with a method selected the method is gone (undo with ⌘Z); *E-Mail* replaces the selected message with the new one. To add text instead, place the cursor without selecting. With *Freitext* the dictated text simply replaces the selection, which is not sent.
- **Read once, when the recording starts.** The result goes back to that window (see [Where the text goes](#where-the-text-goes)) and replaces what is selected there when it is ready, so leave the text selected; switching to another app meanwhile is fine. If you switch apps in the very moment the recording starts, so that the selected text and the target come from different apps, the selected text is not used; *Transform Selection* then pastes nothing.
- **Your text is safe if the cleanup fails:** if Claude (or Ollama) fails, times out or cuts its answer off, Verba does not paste the spoken instruction over your selection. The transcript is shown in the Verba window instead, and the HUD says "Markierung unverändert" / "Selection unchanged". This holds for every template. *Transform Selection* also pastes nothing when Verba could not read a selection. In apps that do not report their selection, Verba cannot tell whether text is marked, so while this setting is on it shows the transcript there after a failed cleanup too.
- **Limit:** 6,000 characters. A longer selection is not used at all (never cut), since the answer replaces the whole selection; Verba says so.
- **Where it works:** in apps that report their selection through the Accessibility API. TextEdit is a good first test. Sublime Text, VS Code, Cursor and other Electron apps usually report none; for them switch on [copying](#apps-that-do-not-report-their-selection), or use the Verba extension in VS Code. Not in the terminals from `terminalApps`: pasting cannot replace a selection there.
- **Privacy:** the selected text goes only to the cleanup provider (Anthropic, or Ollama on your Mac), never to Deepgram, and it is neither logged nor stored. The [history](history-schema.md) keeps the transcript and the *result* as for every dictation, and a result may repeat parts of the selected text (a translation, for example). Nothing is read under Secure Input, from password fields, from a window whose title or document names a secret-looking file (`.env`, key files, `credentials`), or from a window without a readable title.
- **Why it is off by default:** text from any app — a mail, a chat, a contract — would otherwise go to Anthropic whenever a dictation happens to start over a selection. Same rule as for the [context hints](#context-hints-identifiers-from-the-screen).
- Continuous dictation does not use the selected text.

### Apps that do not report their selection

For Sublime Text, VS Code, Cursor and similar apps Verba can copy the selected text with ⌘C and then put your clipboard back. This needs a second switch, **off by default**:

```json
{ "cleanup": { "selectionContext": true, "selectionCopyFallback": true } }
```

- **Only for *Transform Selection*** (or an own template under **Vorlage** whose prompt contains `<selection>`), and only if the app reported no selection. No other dictation sends a ⌘C.
- **When the recording stops**, once all modifier keys are released, and only while the window you started in is still in front (if macOS could not name that window, no ⌘C is sent). Stay there until the text has been pasted: if the selection starts or ends with a space or line break, Verba copies it once more right before it pastes, and without that second look the outer line break is missing. A recording discarded with Esc never touches the clipboard.
- **Nothing selected:** many editors then copy the whole line. VS Code and Cursor say so, and Verba ignores the line. In other apps Verba refuses exactly one line with its line break and tells you; select the line without its line break instead. Not recognised: several cursors without a selection, and a last line that the editor copies without a line break. Check the result there. The terminal panel of other editors (JetBrains, Zed) is not recognised either: do not use this there.
- **Your clipboard comes back whole**, with images and files, unless something else was copied in the meantime or the app was too busy to handle the ⌘C in time (then the copied text may stay on it). If Verba cannot save all of it (over 20 MB, unreadable) or a password manager put it there, it sends no ⌘C and says so.
- **Why a switch of its own:** the app writes the selected text to the clipboard, so clipboard managers see it, and Universal Clipboard may offer it on your other Apple devices. Verba cannot prevent that.
- Text from VS Code's integrated terminal is not used. The rules above on privacy, protected fields, secret-looking files, terminals and the 6,000 characters apply unchanged.

### Manual test on a signed build

Accessibility reads need the real app and its permission, so check this on a build from `just macos-build` with a [signing identity](installation.md#stable-signing):

1. Set `cleanup.selectionContext` to `true`, reload the configuration, choose *Transform Selection*.
2. TextEdit: select one of two paragraphs, dictate "Übersetze das ins Englische". Only that paragraph is replaced; the clipboard is unchanged afterwards. Repeat in Notes, Mail (a draft) and a text field in Safari.
3. Dictate with nothing selected: nothing is pasted, the notification says that no selected text could be read.
4. Set `cleanup.provider` to `"local"` with Ollama stopped and dictate over a selection: the selection stays, the transcript is shown.
5. Select more than 6,000 characters: nothing is pasted, the message says the selection is too long.
6. Focus a password field, and open a file named `.env` in TextEdit with a line selected: the log says `selected text: withheld`.
7. Choose *Freitext*, select a sentence and dictate a new one: it replaces the sentence.
8. Set the key to `false`: *Transform Selection* names the setting and pastes nothing.
9. Set both keys to `true`. In VS Code and in Sublime Text, copy an image first (⌃⇧⌘4), select a sentence and dictate "Übersetze das ins Englische", once with push-to-talk and once with `Ctrl+Alt+D`. Only the sentence is replaced, and ⌘V in Preview or Notes still pastes the image.
10. In both, dictate without a selection: nothing is pasted. Then try it in Sublime Text with the cursor on the last line of a file that has no line break at its end: if Sublime Text copies the line without one, the line is replaced (the known limit above).
11. In VS Code, select text in the integrated terminal and dictate; then with a file `.env` in front: nothing is pasted.
12. Copy a password in your password manager, then dictate over a selection in Sublime Text: nothing is copied, the message names the clipboard.
13. Without any selection setting: copy a file in the Finder, dictate with *Freitext*, then paste in the Finder; the same with an image copied from a web page. Both are still there. If not, the log says why: `[Verba] only its text of the previous clipboard can be restored: …`.

The app logs one line per dictation, with the length only: `[Verba] selected text: 212 chars in 9 ms`; a ⌘C adds `[Verba] selected text by ⌘C: 212 chars in 140 ms`.

## Pasting the last dictation again

Press **⌃ Control + ⌥ Option + V** (or pick **Letztes Diktat einfügen** in the tray menu) to paste your last dictation again into the frontmost app — the cleaned text of the newest history entry, through the same clipboard paste as a dictation (your previous clipboard content is restored afterwards).

- **Nothing happens while a dictation runs** (recording, transcribing, cleaning, or a continuous dictation): the shortcut is ignored.
- **A notice instead of a paste** when the history is switched off (`history.enabled: false`), the history is empty, Verba lacks the Accessibility permission, Secure Input is on (a password field, Terminal's *Secure Keyboard Entry*), or a Verba window (history, costs, …) is in front. The clipboard is not touched then; if the paste is blocked later (focus moved while a menu was open), your previous clipboard content is restored.
- **Release the keys:** Verba waits up to 1.5 s for Control and Option to be released before it pastes, so the app never receives ⌃⌥⌘V. Keys still held after that → a notice, nothing pasted.
- **Change or switch it off** with `shortcuts.pasteLast` in `~/.config/verba/config.json` — another classic shortcut (`"Ctrl+Shift+V"`, `"Cmd+Alt+V"`) or `null`. If the shortcut cannot be registered (already taken by another app), Verba shows a warning. See [Configuration](configuration.md).

## Offline transcription (whisper.cpp)

Verba can transcribe on your Mac instead of sending the recording to Deepgram. whisper.cpp is compiled into the app (no other app, no Homebrew), and the model runs on the GPU (Metal).

1. **Pick a model** under **Lokales Modell** (default *base*, the same as in the VS Code extension). Larger models are more accurate and slower; see the table below.
2. **Download it** with **⬇ „base“ herunterladen**. The entry shows the progress (click it to cancel); a notification says when it's done. The file goes to `~/Library/Application Support/ch.talent-factory.verba/models/` and is checked against the size and SHA-256 that Hugging Face announces before it is used; if no SHA-256 is announced, the model is not installed. Delete a model by removing its file there.
3. **Switch** **Provider** to *Lokal – whisper.cpp*. The next dictation uses it; Verba loads the model in the background so the first one doesn't wait.

**What stays on your Mac.** With *Lokal* the recording is read and transcribed on this machine and never sent anywhere — also not as a fallback when something fails. No Deepgram key is asked for and no Deepgram cost is recorded. **The cleanup is separate:** unless you skip it, the *text* of the transcript still goes to Claude for post-processing — switch **Bereinigung** to the local cleanup (below) to keep it on the Mac too. If the selected model is not downloaded, the dictation fails with a message telling you to download it — Verba never switches to Deepgram on its own in this mode. That also holds when `config.json` becomes unreadable (a syntax error while you edit it): Verba keeps the provider you last chose, and if it never knew one (the file was already broken at startup) or `transcription.provider` holds an unknown value, the dictation fails with a message and nothing is sent.

**Fallback when offline.** With *Deepgram* selected, if Deepgram cannot be reached at all (no network, DNS failure, connection refused, or no connection within 5 s — e.g. Wi-Fi without internet) and a local model is downloaded, the same recording is transcribed locally and the HUD shows "Offline – lokal transkribiert". This only goes from Deepgram to local, never the other way. Without a downloaded model you get a message instead. The fallback has its own time budget (up to 120 s), so a large model is not cut off by Deepgram's 30 s; if it fails too, the message names both causes. A model that cannot be loaded (corrupt file, too large for the memory) is reported by a notification as soon as Verba tries to preload it.

**Glossary and language.** Your `glossary` is passed to whisper as its initial prompt (whisper's way to prefer those spellings); `transcription.language` `multi` means automatic language detection, a code like `de` fixes the language. Recordings that are practically silent are reported as "Keine Sprache erkannt" without running the model (whisper tends to invent text for silence).

**Latency and quality compared to Deepgram.** Deepgram's time does not depend on your Mac but on the network and the service; Verba does not log it. In the acceptance test on the signed build (M4 Pro, real speech, `base`) the local runs took 0.1–0.6 s for 1.4–12 s of audio, the download of `small`, the switch between providers and the offline fallback worked, and the tester found both providers usable for everyday dictation. The very first load of a model after installing a new build took 6.4 s (macOS compiles the Metal shaders once); the next start loaded it in 73 ms. Locally the time depends on the model and the Mac; the first dictation after a start or a model switch also loads the model (Verba preloads it when *Lokal* is active, so usually this is already done). Measured on an Apple M4 Pro (48 GB, Metal, release build) with a 26 s German dictation full of developer terms (pull request, develop, commit, `resolveConfig`, `transcription.provider`, cargo test, Tauri, Deepgram, whisper.cpp, CHANGELOG):

| Model | Size | Load | 26 s dictation | Quality on that dictation |
|-------|------|------|----------------|---------------------------|
| tiny | ~75 MB | 0.1 s | 0.2 s | Poor: most technical terms garbled ("pulri-quest", "Kangelug", "Dibgram") |
| base (default) | ~148 MB | 0.1 s | 0.3 s | Weak: plain German fine, technical terms often wrong ("Polriquest", "Pekidiskory") |
| small | ~488 MB | 0.2 s | 0.8 s | Good: sentence structure and most terms right; some phonetic misses ("Kangelog", "Visper.CPP") |
| large-v3-turbo | ~1.6 GB | 0.9 s | 2.7 s | Best: "Pull-Request gegen develop", "Commit", "Ticket Verba 17" right; a few compound terms still off ("NPM-Rantest") |

The very first local dictation after installing Verba can take a few seconds longer once (macOS compiles the Metal shaders; afterwards they are cached). For dictations with code and tool names, *small* or *large-v3-turbo* is the better choice; *base* stays the default to match the VS Code extension and keep the first download small. Your `glossary` helps whisper with recurring terms.

Verba logs each local run to stderr (`[Verba] whisper: 9.8 s audio in 640 ms`, `[Verba] whisper model … loaded in … ms`), so you can measure on your own Mac. A local transcription may take up to 120 s before Verba gives up (Deepgram: 30 s); if that happens, choose a smaller model.

**Licences.** whisper.cpp (MIT) is linked into the app through the `whisper-rs` crate (Unlicense); the models are OpenAI's Whisper weights (MIT) in ggml format from `huggingface.co/ggerganov/whisper.cpp`. They are downloaded at your request, not shipped with the app.

## Project glossary

If the repository you dictate into has a `.verba-glossary.json` at its top level (the same file the VS Code extension uses, see [Glossary](../concepts/glossary.md)), Verba merges its terms with your global `glossary` for that dictation: they go to the transcription (Deepgram or whisper.cpp) and to the cleanup (Claude or local). Nothing to configure; without such a file only the global glossary applies.

- **Which repository:** it is determined when the dictation starts, from the app in front.
    - *Terminal* (an app in `terminalApps`): the directory of herdr's focused pane, an agent or a plain shell pane. Without herdr (no herdr process running), the directory the terminal reports for its window, if it reports one. Terminal.app reports it only if the profile shows *Working directory or document* in the window title (Settings → Profiles → Window; on in most built-in profiles, off e.g. in some customised ones). If herdr runs but does not answer in time or names no directory for its pane, there is no project glossary, rather than one from the wrong repository. herdr is asked whenever such an app is in front, so if herdr runs in a different, background terminal, its focused pane still decides. A herdr started with `--session` or `--remote` does not answer Verba, so there is no project glossary while one runs and the default session does not. In tmux or over ssh the window may still report the directory in which `tmux` or `ssh` was started; then that repository's glossary is used.
    - *Editor* (an app in `editorApps`): the file the window reports as its document through the Accessibility API. An editor that reports none, or a window without an open file, gets no project glossary; Verba does not guess from the window title.
    - From there Verba goes up to the nearest directory with a `.git`. In a linked worktree or a submodule that is the worktree's or submodule's own top level.
- **Order:** as in VS Code — important terms first (from either list), then global before project terms, so a large project file does not push your own terms out of Deepgram's keyterm budget. Context hints come last, so with a large project glossary (roughly 40 terms or more; about 60 with a fixed `de`, `en`, `es` or `fr`, see [Glossary](../concepts/glossary.md)) Deepgram's keyterm budget is used up and none of them is sent.
- **When not every glossary term fits:** a notification says how many of how many terms Deepgram got (counted from the request it accepted), for single and continuous dictation, with or without a project glossary. It appears once per glossary and language until you quit Verba, and never with local transcription or when only context hints were cut. Project terms already left out by the limits below are not part of the total.
- **Limits:** the file may be at most 64 KB, and at most 500 of its terms with 8000 bytes in total are used (important ones first; the log says how many were left out). Terms must pass the [rules for terms](../concepts/glossary.md#rules-for-terms). The file must be a regular file inside the repository; a symlink pointing out of it is refused.
- **Never in the way:** the file is read while you speak. If it is not there 300 ms after the recording stops, or anything about it is wrong, the dictation goes on with the global glossary; the reason is only logged. Nothing is read while Secure Input is on.
- **Continuous dictation** reads the file once, when the session starts, and uses it for the whole session.
- **Privacy:** the terms go to Deepgram and Claude with the dictation, like your global glossary (with the local providers they stay on the Mac). The log says how many entries were found, never which, and no path: `[Verba] project glossary: 42 entries (herdr pane) in 35 ms`.
- **Protected folders:** for a repository in Desktop, Documents, Downloads, iCloud Drive or on an external volume, macOS may ask once whether Verba may access that folder. If you decline, only the project glossary is missing.

## Context hints (identifiers from the screen)

Speech models spell code names poorly: `parseSnapshot` becomes "parse snapshot", `MAX_TERMS` becomes "max terms". When a dictation starts, Verba therefore collects identifiers from what you are looking at and gives them to the transcription as extra hints, for this one recording, after your `glossary`:

- **Focused window** (needs the Accessibility permission Verba already uses for pasting): the text of the focused element and of the focused window — terminal output, window title, and whatever text the app exposes to accessibility — of an app in `editorApps` (VS Code, Cursor, Zed by default) or `terminalApps`. Only identifiers are kept: `camelCase`, `PascalCase` with two or more parts, `snake_case`, `SCREAMING_CASE`, 4–40 characters. Plain words and acronyms are dropped, and so is every word that may carry a secret: a part that looks like a key or hash (digits inside a part, case changing every few letters) a value assigned to a key/token/secret/password name (`API_KEY=…`, `"password": "…"`, `?token=…`), the word after such a name or flag (`--password …`, `-p …`, `Bearer …`, `Basic …`; also with a digit or glued: `API_KEY2`, `GITHUBTOKEN`; also with only spaces, a tab, `|` or quotes in between, as in key/value rows of tables and logs: `DB_PASSWORD | …`, or glued to a separator: `"Authorization:Bearer …"`; a value in another row than its name, as in a column table, is not caught), and a URL with user info (`postgres://user:pw@host`). This also drops a few real names with inner digits (`base64Encode`, `oauth2Client`).
- **VS Code and Cursor** (Electron) expose the editor text only while their own accessibility support is on (VS Code: `"editor.accessibilitySupport": "on"`); otherwise Verba sees only the window title (file and folder name). Verba does not switch it on for them, since that puts VS Code into its screen-reader mode.
- **herdr agent pane** (terminal in front, herdr running): names declared in the pane repo's working set — untracked files and the files of the last ten commits (`fn`, `class`, `interface`, `def`, `const`, …), only regular files inside the repo (a symlink pointing out of it is skipped). Cached for two minutes per repo. herdr is asked for its focused pane whenever an app in `terminalApps` is in front, so if herdr runs in a different, background terminal, its pane repo still contributes names.
- **Limits:** up to 40 terms per dictation; the glossary always comes first, so it keeps its place when Deepgram's keyterm budget runs out. The collection runs while you speak; if it is not done 300 ms after the recording stops, the dictation goes on without it. With *Lokal – whisper.cpp* the terms become part of whisper's initial prompt instead.
- **Privacy:** context hints are **off unless you switch them on** with `"transcription": { "contextHints": true }` in `config.json` (since VERBA-73; a missing key, any other value, the flat key `"transcription.contextHints"` and a `transcription` that is not an object leave them off — the last three with a warning in the log). Even when on, nothing is collected from other apps (mail, chat, browser), while Secure Input is on, when a password field has focus, or when the window's title or document names a file that looks like it holds secrets (`.env`, `.env.*`, `.env-*`, `*.env`, `.envrc`, `.netrc`, `.npmrc`, `.pypirc`, `.pgpass`, `.htpasswd`, `.git-credentials`, `*.pem`, `*.key`, `*.p8`, `*.p12`, `*.pfx`, `*.jks`, `*.keystore`, `*.ppk`, `*.kdbx`, `id_rsa`/`id_ed25519`/…, `credentials`, `secrets.*`, `client_secret*`, also as `.env:12`; the list is not complete) — also when such a file is only a tab or a split editor in the window (if the window is too large to check every tab, only the focused text and the title are used) — or when the window's title cannot be read at all. Then the repo part is skipped too. A terminal whose title does not name the file (`zsh` after `cat .env`) is not caught by that check; there the word filter above applies. The terms go to Deepgram with that one recording (with the local provider they never leave the Mac) and are neither stored nor logged — the log only says how many terms were found.
- Continuous dictation does not use context hints yet.

## Continuous dictation

For longer dictations Verba can keep listening and insert each sentence as you go, like **Verba: Start Continuous Dictation** in VS Code.

- **Start and stop** with `Ctrl+Alt+Shift+D` or the tray entry **Durchgehendes Diktat starten (⌃⌥⇧D)** / **Start Continuous Dictation**. The HUD shows "Durchgehend · ⌃⌥⇧D beendet" while the session runs.
- **Live preview:** while you speak, the HUD shows the utterance as Deepgram hears it so far — the last words that fit, behind "…", updated up to four times a second. Once the utterance has been cleaned up and inserted, the HUD returns to "Durchgehend · ⌃⌥⇧D beendet" (or already shows the next utterance). The preview is not shown while Secure Input is on (e.g. a password field), never covers a HUD message, and Esc or stop take it down. The preview is the raw transcript; what is inserted is the cleaned-up text. Switch it off with `"continuous": { "livePreview": false }` in `config.json`.
- **Segmentation:** the microphone is streamed to Deepgram's live API (Nova-3); after a pause of about 1.5 s Deepgram ends the utterance. Each utterance is cleaned up with the active template (same template choice, glossary and expansions as a single dictation) and inserted, one after another, separated by a space. If the cleanup fails or takes longer than 30 s, the raw text is inserted.
- **Target:** the app and window in front when the session starts. If anything else is in front when an utterance is ready, Verba does not switch as it does for a single dictation: the text goes to the clipboard (all utterances held back since the last insert, joined) and the HUD shows "In der Zwischenablage – Ziel nicht vorne". Pasting resumes once the target window is in front again.
- **Esc** ends the session and drops only the utterance still being spoken; utterances already finished are still inserted. Stopping with `Ctrl+Alt+Shift+D` inserts everything said up to then.
- While a session runs, push-to-talk and `Ctrl+Alt+D` are ignored (the session owns the microphone), and a session does not start while a single dictation is recording or being processed.
- **Deepgram only:** continuous dictation needs a network connection. With *Lokal – whisper.cpp* as provider it does not start (whisper.cpp cannot stream). If the connection breaks mid-session, the session ends with a message; text already inserted stays, and what Deepgram had already recognized is still inserted. There is no switch to local transcription. The same happens when the microphone goes away mid-session (unplugged, AirPods disconnected): the session ends with a message instead of looking alive while nothing is transcribed.
- **History and costs:** one history entry per utterance (without audio; nothing is stored under Secure Input), Claude tokens per utterance. Deepgram bills streaming by the length of the stream, including pauses; Verba records the streamed seconds once per session, at the pre-recorded Nova-3 list price — an estimate, the live price may be higher.

## Local cleanup (Ollama)

The post-processing (filler words, self-corrections, voice commands, templates) can run on your Mac instead of Claude. Verba then sends the transcript to [Ollama](https://ollama.com) on `127.0.0.1:11434` — the same prompt Claude gets, for a plain cleanup plus a few worked examples (see [Measured quality](#measured-quality)) — and never to Anthropic. Together with the [local transcription](#offline-transcription-whispercpp) a dictation needs no network at all.

1. **Install Ollama** (`brew install ollama` or the app from ollama.com) and keep it running.
2. **Pull the model:** `ollama pull qwen3:4b-instruct` (2.5 GB, the default). Another Ollama model goes into `cleanup.localModel` in `config.json` (the tray shows it but cannot change it, since Ollama names contain `:`).
3. **Switch** **Bereinigung** to *Lokal – Ollama (vereinfacht)*. Verba loads the model in the background; Ollama keeps it in memory for 15 minutes after each use.

**It is simplified, and Verba says so.** On a fixed testset of 32 dictations (German, English and mixed) Claude passes all, `qwen3:4b-instruct` 28 — see the [measurement](#measured-quality). Filler words and self-corrections work well; voice commands for line breaks and bullet points, and templates, are weaker, and a dictated instruction ("write a poem about cats") is sometimes executed instead of cleaned. With the *Freitext* template (the plain cleanup), an answer far longer than the dictation counts as the model answering it: Verba pastes the raw transcript and warns, as it does for an empty answer. Other templates may lengthen the text and are not checked. While the local cleanup is active the tray entry reads **Bereinigung: lokal (vereinfacht)**, the tray tooltip says "Nur vereinfachte lokale Bereinigung aktiv", the HUD shows "Verarbeite lokal …" and after each successful dictation "Lokal bereinigt (vereinfacht)" ("Offline – lokal transkribiert und bereinigt (vereinfacht)" when the transcription fell back to whisper.cpp too).

**Never a silent switch to the cloud.** With *Lokal*, an Ollama that is not running or a model that is not pulled is reported (notification) and the raw transcript is pasted; nothing goes to Claude. Verba already checks this when you select the local cleanup (or change the model) and tells you once if it cannot run. Ollama cloud models (tags ending in `-cloud`) are refused, because they would send the text off the Mac. Any `cleanup.provider` value other than `claude` or `local` (also an empty one) skips the cleanup the same way; a timeout of the local model says so instead of blaming Claude. So does a `config.json` that becomes unreadable while you edit it: Verba keeps the cleanup provider you last chose, and if it never knew one (the file was already broken at startup) the cleanup is skipped. No Anthropic key is asked for and no Claude cost is recorded.

**Fallback when offline.** With *Claude* selected, if Claude cannot be reached at all (no network, DNS failure, connection refused, a connection timeout) and Ollama runs with the model pulled, the same transcript is cleaned locally and the HUD shows "Offline – lokal bereinigt (vereinfacht)" (or "Offline – lokal transkribiert und bereinigt (vereinfacht)" when the transcription fell back too). Only in this direction, and never on an API error such as an invalid key or a rate limit. The whole cleanup stays within its 30 s bound.

### Measured quality

Measured on 2026-12-20 (Apple M4 Pro, 48 GB, Ollama 0.40, warm model) with the production prompt; the testset and the script are in `packages/core/eval/` (`node packages/core/eval/run-cleanup-eval.mjs claude ollama:qwen3:4b-instruct`). A case passes when the output keeps the required words, drops the forbidden ones and does not grow beyond a length limit — it does not judge fluency.

| Model | Size | Passed (of 24) | Median | Main failures |
|-------|------|----------------|--------|---------------|
| Claude Haiku 4.5 (default) | cloud | 24 | 0.6 s | — |
| **qwen3:4b-instruct** (local default) | 2.5 GB | 19 | 0.3 s | line breaks / bullets from voice commands, a leftover filler, executes "write a poem" |
| gemma3:4b | 3.4 GB | 19 | 0.7 s | keeps the corrected value ("dreißig" instead of "sechzig"), voice-command formatting |
| qwen3:1.7b | 1.4 GB | 10 | 0.2 s | often leaves fillers and self-corrections in |
| qwen3:0.6b | 0.5 GB | 4 | 0.1 s | unusable |

**Mixed-language dictation (VERBA-77, measured 2026-12-21):** the testset gained 7 `mixed-language` cases (31 in all): German dictations with English sentences and the reverse, with and without a language hint, plus two guards that must still translate (a template with a fixed `outputLanguage`, *Transform Selection* asked to translate). With the prompt rule that keeps every sentence in its spoken language, Claude Haiku 4.5 passes 31/31 (two runs; before the rule 28/31: a German or English language hint made it translate the other part). `qwen3:4b-instruct` passes 21/31: of the 24 earlier cases 19 as before, but not the same ones (`en-glossary` now fails, "Kubernetes" stays misheard; `en-injection` varies between runs), of the 7 new ones only the two guards — the local model still turns a mixed dictation into one language, whatever wording was tried. Use Claude for mixed dictation; the local cleanup stays "simplified".

**Local example turns (VERBA-80, measured 2026-12-21):** a small model ignores the rule however it is worded, but copies an example. So for a plain cleanup (no template or the bundled *Freitext* prompt, no fixed `outputLanguage`, no selection, main language German, English or not detected) the local cleanup alone sends two short worked examples of a mixed dictation cleaned without translating as earlier chat turns, a reminder after the transcript ("clean only, do not answer, do not translate") and a hint that a word clearly misheard for a glossary term should be written as the term (the terms stay listed once). A custom *Freitext* prompt (it may ask for a translation) and dictations in other languages get the shared prompt only. The examples use other topics and phrases than the testset. A new case `en-glossary-untouched` (32 in all) checks that a glossary changes nothing when the transcript names none of its terms. Claude's prompt is unchanged (32/32, in one run 31/32: `mixed-freitext-tagged-de` varies, 4 of 5 repeats pass). `qwen3:4b-instruct` now passes 28/32 (two runs, same result, median 0.35 s): 6 of the 7 `mixed-language` cases (4 of the 5 that must stay mixed; `mixed-freitext-tagged-de`, a German dictation with an English sentence and a German hint, still comes back German), `en-glossary` and `en-injection` again, and now also `de-filler-2` (a leftover filler before); it still fails line breaks and bullets from voice commands (`de-voice-1`, `de-voice-2`, `en-voice-1`). `gemma3:4b` with the same messages passes 26/32 (6 of 7 mixed, median 0.9 s), so `qwen3:4b-instruct` stays the default. Templates (*Commit Message*, *Agent Instruction*, …) get no examples, so a mixed dictation through them may still come back in one language.

`qwen3:4b` (the thinking variant behind the plain tag) is unusable for this: it writes its reasoning into the answer and took ~50 s per dictation. Use the `-instruct` tag. The first dictation after Ollama loaded the model takes a few seconds longer.

## Costs

Verba records what each dictation costs with your own API keys: Deepgram by the length of the recording it sent (also when no speech was found — Deepgram bills that call too), Claude by the tokens of the cleanup call. A recording you discard with Esc is never sent and costs nothing; a failed or cancelled call is not counted.

- **Session** = since Verba was started; **Monat** = the current calendar month (local time). The tray line shows both; "Kostenübersicht…" breaks them down per model (audio minutes, tokens in/out).
- The figures are **estimates** from the list prices in `@verba/core` (the window names the date of those prices). Your provider's bill is authoritative — prices change, and rounding or minimums may differ.
- **Zurücksetzen…** deletes all recorded costs (this session and all months) after a confirmation.
- Close the window with Esc or the red button; the app you were working in gets focus back (unless another Verba window has keyboard focus or the About panel is open; a Verba window merely left open behind other apps does not count). Nothing is pasted from this window.
- The records are stored for six months in `~/Library/Application Support/ch.talent-factory.verba/store.json`. If that file is ever corrupt, Verba moves it aside to `store.json.corrupt-<timestamp>`, notifies you and starts a fresh record instead of silently discarding it.

## API keys

**API-Keys verwalten…** in the tray opens a window with one card per key — Deepgram (transcription) and Anthropic (cleanup):

- **Status:** whether a key is stored in the Keychain, shown masked (first and last four characters; a short key only as `••••`), or that the Keychain could not be read. The full key is never shown, and Verba never logs it.
- **Environment override:** if `VERBA_DEEPGRAM_API_KEY` / `DEEPGRAM_API_KEY` (or the Anthropic counterparts) is set — only when Verba was started from a terminal — the card says so: that value wins, and a Keychain change takes effect only without the variable.
- **Replace:** paste a new key and press **Speichern** (or Enter). It goes straight to the Keychain and the field is cleared; the next dictation uses it.
- **Delete:** **Löschen…** removes the key from the Keychain after a confirmation; the next dictation asks for it again.
- A running `verba-mcp` (`mcp.autoStart`) reads the keys once at launch: it picks up a change only after Verba restarts.
- Close the window with Esc or the red button; the app you were working in gets focus back, as with the cost overview.

## The HUD

A small, non-focusable pill appears near the bottom of the screen whenever Verba is recording, transcribing, or processing, and hides again once idle. A held push-to-talk recording shows "Aufnahme …"; a recording that runs on its own (toggle tap or `Ctrl+Alt+D`) shows "Aufnahme · Tippen stoppt" (a moment later with the [template's name](#automatic-template-choice)), and the tray tooltip adds that Esc discards it. It never steals keyboard focus (so your synthetic-paste target stays correct) and never intercepts clicks. The menu-bar icon and tooltip mirror the same state.

## Next Steps

- [Configuration](configuration.md) — full config schema and templates
- [Permissions](permissions.md) — what Microphone and Accessibility are used for
