# Installation

!!! warning "Public Beta"
    There is no packaged `.dmg` yet. The macOS app is installed by building it from source.

## Prerequisites

- **Rust toolchain** and the [Tauri prerequisites](https://v2.tauri.app/start/prerequisites/) for macOS (Xcode Command Line Tools, etc.)
- **Node.js** (for the npm workspace and the Vite frontend)
- **ffmpeg** is *not* required for the macOS app — it captures audio natively via `cpal`. It's only needed if you also plan to use the VS Code extension; see [Prerequisites](../getting-started/prerequisites.md).

## Build and Run

Clone the repository and run the app through its `just` recipe:

```bash
git clone https://github.com/talent-factory/verba.git
cd verba
npm install
just macos-dev   # compiles @verba/core, starts vite, launches the Tauri app
```

`just macos-dev` depends on the `compile-core` recipe, so it always compiles `@verba/core` to `dist/` before starting Vite and launching Tauri — the macOS app imports `@verba/core`'s built output, not its TypeScript source, so skipping this step leaves it running against a stale build.

The first run will ask for your Deepgram and Anthropic API keys (stored in the system Keychain) and will prompt for Microphone and Accessibility permissions — see [Permissions](permissions.md).

## Building an App Bundle

`just macos-dev` runs the raw binary from a terminal, so macOS checks the *terminal's* permissions, not Verba's. To use Verba like a normal app, build the bundle and install it:

```bash
just macos-build
# → apps/macos/src-tauri/target/release/bundle/macos/Verba.app (and a .dmg next to it)
```

Copy `Verba.app` to `/Applications` and start it with `open -a Verba` (not by running `Verba.app/Contents/MacOS/verba-macos` from a terminal).

### Stable signing

macOS remembers permissions (Input Monitoring, Accessibility, Microphone) and Keychain access by the app's **code signature**. An ad-hoc signed build gets a new signature on every rebuild, so macOS treats each build as a new app: the switches in System Settings stay on but no longer apply, and the Keychain asks again. `just macos-build` therefore signs the bundle with a fixed **Apple Development** certificate. The app is then identified by its bundle ID `ch.talent-factory.verba` plus the certificate, and permissions survive rebuilds.

The signing identity is personal and is never committed. Find yours with:

```bash
security find-identity -v -p codesigning
# 1) <SHA-1> "Apple Development: <Your Name> (<CERT-ID>)"
```

Provide it in one of two ways (the environment variable wins):

- **Environment variable:** `export APPLE_SIGNING_IDENTITY="Apple Development: <Your Name> (<CERT-ID>)"` (e.g. in `~/.zshrc`). The Tauri bundler reads this variable natively.
- **Local file:** put the identity on a single line into `apps/macos/.signing-identity`. The file is git-ignored. In a git worktree, each worktree needs its own copy.

`just macos-build` checks that the identity exists in your keychain and stops with an error if it does not. Without any identity it prints a warning and falls back to an **ad-hoc** build (the old behaviour): it works, but macOS forgets the permissions and Keychain access after every rebuild.

Check a signed build:

```bash
APP=apps/macos/src-tauri/target/release/bundle/macos/Verba.app
codesign -dvv "$APP"        # Identifier=ch.talent-factory.verba, TeamIdentifier=<your team>
codesign -d -r- "$APP"      # designated => identifier "ch.talent-factory.verba" and anchor apple generic …  (no cdhash)
codesign --verify --deep --strict --verbose=2 "$APP"
```

Signed builds use **Hardened Runtime** (`flags=0x10000(runtime)` in `codesign -dvv`). Because the stable signature lets Verba keep Input Monitoring, Accessibility and Microphone across rebuilds, Hardened Runtime's library validation keeps other processes from injecting code (e.g. via `DYLD_INSERT_LIBRARIES`) into an app holding those grants. Its only entitlement is `com.apple.security.device.audio-input` in `apps/macos/src-tauri/Entitlements.plist`; without it the microphone records silence. Never add `cs.allow-dyld-environment-variables` or `cs.disable-library-validation` there.

This is local signing only: the bundle is not notarized and Gatekeeper (`spctl`) rejects it on other Macs. Developer ID signing and notarization belong to the release work.

### One-time migration from an ad-hoc build

Permissions granted to an earlier ad-hoc build are bound to that build's signature and do not carry over to the first signed build. Do this once, after installing the first signed `Verba.app` to `/Applications`:

1. Quit Verba (tray menu → Quit).
2. **System Settings → Privacy & Security → Input Monitoring:** select Verba, remove it with **–**, add `/Applications/Verba.app` again with **+**, make sure the switch is on.
3. **System Settings → Privacy & Security → Accessibility:** the same — remove Verba with **–**, add it again with **+**, switch on.
4. **Microphone:** this list has no **+**/**–**. Start Verba and dictate once; if macOS asks for microphone access, allow it. If it does not ask and recordings stay empty ("no speech"), reset the entry in Terminal with `tccutil reset Microphone ch.talent-factory.verba`, start Verba again and allow the prompt.
5. Start Verba with `open -a Verba`. On the first Keychain access macOS may ask whether Verba may use the stored Deepgram / Anthropic key: enter your login password and choose **Always Allow**.

After that, later `just macos-build` + reinstall keep all grants and need no Keychain confirmation, as long as the same certificate is used. Switching to a different certificate (or back to ad-hoc) requires this migration again.

## Next Steps

- [Usage](usage.md) — hotkey, tray menu, and HUD
- [Configuration](configuration.md) — `~/.config/verba/config.json`
