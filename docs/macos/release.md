# Releasing the macOS App

The macOS app ships as one signed, notarized DMG per version for Apple Silicon (`Verba_<version>_aarch64.dmg`), built by the GitHub Actions workflow `.github/workflows/macos-release.yml`. It is separate from release-please, which versions the VS Code extension only.

This page is for maintainers. Users install from the DMG as described in [Installation](installation.md).

## How a release runs

1. Bump the app version by hand in `apps/macos/package.json`, `apps/macos/src-tauri/Cargo.toml` and `apps/macos/src-tauri/tauri.conf.json` (plus both lockfiles; a Rust test keeps them equal) and merge it to `main`.
2. Tag that commit `macos-v<version>` (for example `macos-v1.1.0`) and push the tag.
3. The workflow:
    - checks that the tag matches all three version fields and creates a **draft** GitHub Release;
    - builds on a `macos-15` runner (Apple Silicon) with `just macos-build`, signed with the **Developer ID Application** certificate. The recipe's checks run as locally: the bundled verba-mcp is present and starts, Node carries only `allow-jit`, the app carries the microphone entitlement and nothing that would weaken Hardened Runtime, the signer is the expected one, the seal verifies, and every Mach-O in the bundle has Hardened Runtime and a secure timestamp;
    - lets Tauri notarize and staple `Verba.app`, then notarizes and staples the DMG itself (on a rejection the notary log is printed in the job);
    - checks Gatekeeper acceptance (`spctl`, `stapler validate`) and uploads the DMG with its `.sha256` file to the draft release.
4. Review the draft on GitHub, add release notes and publish it. Only published releases count for the in-app update notice.

A re-run of the workflow for the same tag replaces the files of a **draft** release; once the release is published, the workflow refuses to touch it — bump the version instead. Missing secrets stop the build job right at the start, naming each one.

The About panel of these builds says "Signed and notarized by Apple." (the workflow sets `VERBA_DISTRIBUTION=release`); every other build keeps the "built from source" note.

The in-app update notice looks only at published releases whose tag starts with `macos-v` (drafts, prereleases and the VS Code extension's releases are ignored), so the tag prefix matters.

## One-time setup

Notarization needs a paid membership in the **Apple Developer Program**. The Apple Development certificate used for local builds is not enough: Gatekeeper accepts only Developer ID–signed, notarized apps downloaded from the internet.

### 1. Developer ID Application certificate

1. In the Apple Developer account, **Certificates, Identifiers & Profiles → Certificates → +**, choose **Developer ID Application** (G2 Sub-CA) and follow the steps (a certificate signing request from Keychain Access).
2. Install the downloaded certificate in your login keychain, then export **certificate and private key together** from Keychain Access as a `.p12` file with a strong password.
3. Base64-encode it for the secret: `base64 -i DeveloperID.p12 | pbcopy`.

Keep the `.p12` and its password out of the repository. Delete the local `.p12` file once it is stored in GitHub and in your password manager.

### 2. App Store Connect API key (for notarytool)

1. **App Store Connect → Users and Access → Integrations → App Store Connect API → Team Keys → +**, name it e.g. "Verba notarization", access **Developer**.
2. Note the **Issuer ID** (above the table) and the **Key ID** of the new key.
3. Download the private key `AuthKey_<Key ID>.p8` — this works only once.

### 3. GitHub repository secrets

**Settings → Secrets and variables → Actions → New repository secret**:

| Secret | Value |
|--------|-------|
| `APPLE_CERTIFICATE` | Base64 of the `.p12` from step 1 |
| `APPLE_CERTIFICATE_PASSWORD` | Password of that `.p12` |
| `KEYCHAIN_PASSWORD` | Any long random string; protects the temporary keychain on the runner |
| `APPLE_API_ISSUER` | Issuer ID from step 2 |
| `APPLE_API_KEY` | Key ID from step 2 |
| `APPLE_API_PRIVATE_KEY` | Full text of `AuthKey_<Key ID>.p8`, including the `BEGIN`/`END` lines |

The workflow imports the certificate into a temporary keychain and deletes it right after the build, writes the API key to the runner's temp directory and removes it after the DMG is notarized. Secrets are never printed. The two passwords are passed to `security` as command-line arguments while the keychain is set up, so they are briefly visible in the runner's process list; the runner is a fresh, single-job GitHub VM, so nothing else of ours sees them.

**Accepted risk:** `just macos-build` signs and notarizes the app in the same command that compiles it. While it runs, the signing keychain is unlocked and in the search list, and the API key file exists. Every crate's `build.rs`, every npm script and Vite run during that step could therefore sign or notarize its own binaries with Verba's Developer ID. Keep dependency updates reviewed (lockfiles, `npm audit`, Dependabot) and revoke the certificate and the API key at once if a compromised dependency ever reaches a release build.

### 4. First run

Push a tag for the current version (e.g. `macos-v1.0.0`) and watch the run. If notarization fails, the job prints Apple's notary log, which names each rejected file and the reason.

If the certificate import step reports no valid Developer ID identity, the `.p12` usually lacks the private key, or the runner lacks the intermediate "Developer ID Certification Authority" certificate — export it from Keychain Access and include it in the `.p12`.

## Runner notes

- There is no Intel DMG. The first release run (1.0.0) hung for over 20 minutes on the `macos-15-intel` runner in `brew install`: Homebrew no longer ships Intel bottles, so it compiled the tools from source. Intel Macs build from source instead. To bring an Intel DMG back, build it on Apple Silicon with `--target x86_64-apple-darwin` (which also needs an x86_64 Node for the bundled verba-mcp) rather than on an Intel runner.
- The bundled Node is the runner's Node 24 from `actions/setup-node`; `stage-mcp.sh` rejects anything older than 24 or an odd release line.

## Switching from a source build

Users who used a self-built Verba before have to grant Input Monitoring, Accessibility and Microphone once more and confirm the Keychain prompt with **Always Allow**, because the Developer ID signature is a different code identity than their Apple Development or ad-hoc build. The steps are the same as in [One-time migration](installation.md#one-time-migration-from-an-ad-hoc-build).
