# Installation

## Install from the DMG

Download `Verba_<version>_aarch64.dmg` from the [GitHub Releases](https://github.com/talent-factory/verba/releases) page — look for a release tagged `macos-v…`. The DMG is for **Apple Silicon** Macs (M1 and later); on an **Intel** Mac, [build from source](#build-from-source).

Open the DMG, drag **Verba** to **Applications** and start it from there. The app is signed with a Developer ID and notarized by Apple, so macOS opens it without a Gatekeeper warning. The DMG has a `.sha256` file next to it; check it with `shasum -a 256 -c Verba_<version>_aarch64.dmg.sha256` in the download folder.

On the first launch a **Getting started** window explains the three permissions Verba needs (Microphone, Input Monitoring, Accessibility), shows which are granted and opens the right System Settings pane — see [Permissions](permissions.md). Reopen it any time from the tray menu (**Erste Schritte…** / **Getting started…**). The first dictation asks for your Deepgram and Anthropic API keys (stored in the Keychain).

**Updates.** Verba checks GitHub once a day for a newer `macos-v…` release. If there is one, the tray menu shows **Update verfügbar: x.y.z – herunterladen…** / **Update available: x.y.z – download…**, which opens the release page; download the new DMG and replace the app in Applications. Verba never downloads or installs anything itself. Switch the check off with `"updates": { "check": false }` in `~/.config/verba/config.json` ([Configuration](configuration.md)).

**Coming from a source build?** The DMG's signature is a different code identity than your own build, so macOS asks again: grant Input Monitoring, Accessibility and Microphone once more and choose **Always Allow** at the first Keychain prompt — the steps are those of the [one-time migration](#one-time-migration-from-an-ad-hoc-build). Remove the old `Verba.app` first.

## Build from source

Building from source is for development, for trying unreleased changes, and for Intel Macs (there is no Intel DMG).

### Prerequisites

- **Rust toolchain** and the [Tauri prerequisites](https://v2.tauri.app/start/prerequisites/) for macOS (Xcode Command Line Tools, etc.)
- **cmake** (`brew install cmake`): the build compiles whisper.cpp into the app for offline transcription (VERBA-17). The first build takes a few minutes longer.
- **Node.js** (for the npm workspace and the Vite frontend). `just macos-build` also copies this Node into the app as the runtime of the bundled MCP server, so it must be Node 24 or newer and not Node 25 (an odd release line that never becomes LTS); otherwise the build stops with a message. Set `VERBA_MCP_NODE=/path/to/node` if the `node` on your `PATH` is too old, Node 25 or a version-manager shim (the build needs the real binary) — see [MCP Server](../mcp-server.md).
- **ffmpeg** is *not* required for the macOS app — it captures audio natively via `cpal`. It's only needed if you also plan to use the VS Code extension; see [Prerequisites](../getting-started/prerequisites.md).

### Build and Run

Clone the repository and run the app through its `just` recipe:

```bash
git clone https://github.com/talent-factory/verba.git
cd verba
npm install
just macos-dev   # compiles @verba/core, starts vite, launches the Tauri app
```

`just macos-dev` depends on the `compile-core` recipe, so it always compiles `@verba/core` to `dist/` before starting Vite and launching Tauri — the macOS app imports `@verba/core`'s built output, not its TypeScript source, so skipping this step leaves it running against a stale build.

The first run will ask for your Deepgram and Anthropic API keys (stored in the system Keychain) and will prompt for Microphone and Accessibility permissions — see [Permissions](permissions.md).

### Building an App Bundle

`just macos-dev` runs the raw binary from a terminal, so macOS checks the *terminal's* permissions, not Verba's. To use Verba like a normal app, build the bundle and install it:

```bash
just macos-build
# → apps/macos/src-tauri/target/release/bundle/macos/Verba.app
#   (the .dmg goes to apps/macos/src-tauri/target/release/bundle/dmg/)
```

Copy `Verba.app` to `/Applications` and start it with `open -a Verba` (not by running `Verba.app/Contents/MacOS/verba-macos` from a terminal).

#### Stable signing

macOS remembers permissions (Input Monitoring, Accessibility, Microphone) and Keychain access by the app's **code signature**. An ad-hoc signed build gets a new signature on every rebuild, so macOS treats each build as a new app: the switches in System Settings stay on but no longer apply, and the Keychain asks again. `just macos-build` therefore signs the bundle with a fixed **Apple Development** certificate. The app is then identified by its bundle ID `ch.talent-factory.verba` plus the certificate, and permissions survive rebuilds.

The signing identity is personal and is never committed. Find yours with:

```bash
security find-identity -v -p codesigning
# 1) <SHA-1> "Apple Development: <Your Name> (<CERT-ID>)"
```

Provide it in one of two ways (the environment variable wins):

- **Environment variable:** `export APPLE_SIGNING_IDENTITY="Apple Development: <Your Name> (<CERT-ID>)"` (e.g. in `~/.zshrc`). The Tauri bundler reads this variable natively.
- **Local file:** put the identity on a single line into `apps/macos/.signing-identity`. The file is git-ignored. In a git worktree, each worktree needs its own copy.

The identity is either the certificate name in quotes above (without the quotes) or its 40-character SHA-1. Use the SHA-1 if two certificates share the same name.

`just macos-build` checks the identity before building and stops with an error if it is not in your keychain, is ambiguous, or if `apps/macos/.signing-identity` exists but is empty. After a signed build it verifies that the bundle is signed by that certificate and carries the microphone entitlement, and stops with an error otherwise. Without any identity it falls back to an **ad-hoc** build (the old behaviour) and prints a warning before and after the build: it works, but macOS forgets the permissions and Keychain access after every rebuild.

Check a signed build by hand:

```bash
APP=apps/macos/src-tauri/target/release/bundle/macos/Verba.app
codesign -dvv "$APP"        # Identifier=ch.talent-factory.verba, TeamIdentifier=<your team>, flags=0x10000(runtime)
codesign -d -r- "$APP"      # designated => identifier "ch.talent-factory.verba" and anchor apple generic …  (no cdhash)
codesign -d --entitlements - --xml "$APP"   # contains com.apple.security.device.audio-input
codesign --verify --deep --strict --verbose=2 "$APP"
```

Signed builds use **Hardened Runtime**. Because the stable signature lets Verba keep Input Monitoring, Accessibility and Microphone across rebuilds, it matters that no other process can run code inside Verba: Hardened Runtime ignores `DYLD_*` environment variables such as `DYLD_INSERT_LIBRARIES`, and its library validation refuses libraries signed by another team. Its only entitlement is `com.apple.security.device.audio-input` in `apps/macos/src-tauri/Entitlements.plist`; without it the microphone records silence. Never add `cs.allow-dyld-environment-variables` or `cs.disable-library-validation` there — they switch exactly these two protections off.

This is local signing only: the bundle is neither Developer ID–signed nor notarized, so Gatekeeper (`spctl --assess`) rejects it. It still runs on the Mac that built it because locally built apps are not quarantined; once downloaded or copied to another Mac, Gatekeeper blocks it. The DMGs on GitHub Releases are Developer ID–signed and notarized by the release workflow — see [Releasing the macOS App](release.md).

#### One-time migration from an ad-hoc build

Permissions granted to an earlier ad-hoc build are bound to that build's signature and do not carry over to the first signed build. Do this once, after installing the first signed `Verba.app` to `/Applications`:

1. Quit Verba (tray menu → Quit). Steps 2–4 must happen while Verba is not running.
2. **System Settings → Privacy & Security → Input Monitoring:** select Verba, remove it with **–**, add `/Applications/Verba.app` again with **+**, make sure the switch is on.
3. **System Settings → Privacy & Security → Accessibility:** the same — remove Verba with **–**, add it again with **+**, switch on.

    Instead of removing with **–** you can reset both entries in Terminal: `tccutil reset ListenEvent ch.talent-factory.verba` and `tccutil reset Accessibility ch.talent-factory.verba`. Verba never triggers these system prompts itself, so afterwards add `/Applications/Verba.app` with **+** in both lists (the tray entry "⚠ … fehlt – Einstellungen öffnen…" opens the right pane).
4. **Microphone:** this list has no **+**/**–**. Optionally reset it in Terminal with `tccutil reset Microphone ch.talent-factory.verba`, so that macOS asks again on the first recording.
5. Start Verba with `open -a Verba` and dictate once:
    - If macOS asks for microphone access, allow it. If it does not ask and recordings stay empty ("no speech"), quit Verba, run the `tccutil reset Microphone …` command from step 4 and try again.
    - On the first Keychain access macOS may ask whether Verba may use the stored Deepgram / Anthropic key: enter your login password and choose **Always Allow**.

After that, later `just macos-build` + reinstall keep all grants and need no Keychain confirmation, as long as the same certificate is used. Switching to a different certificate (or back to ad-hoc) requires this migration again.

## Next Steps

- [Usage](usage.md) — hotkey, tray menu, and HUD
- [Configuration](configuration.md) — `~/.config/verba/config.json`
