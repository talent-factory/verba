# justfile — verba task runner
#
# Run `just` (or `just --list`) to see all recipes.
# Stack: VS Code extension (TypeScript, npm workspaces) in the repo root +
# `packages/core` · `apps/macos`: Tauri menu-bar app skeleton (M1, macOS only).
#
# Convention: unprefixed recipes = VS Code extension (primary product).
# `macos-*` = apps/macos Tauri app.

# Default — show available recipes
default:
	@just --list

# ─── Setup ────────────────────────────────────────────────────────────────────

# Install all workspace dependencies (root + packages/core + apps/macos)
[group('setup')]
install:
	npm install

# ─── Extension (VS Code) ──────────────────────────────────────────────────────

# Compile and open the extension in a new VS Code Extension Development Host
[group('extension')]
dev:
	npm run dev

# Compile TypeScript (packages/core + root)
[group('extension')]
compile:
	npm run compile

# Compile TypeScript in watch mode
[group('extension')]
watch:
	npm run watch

# Run the full test suite (compile + unit + integration)
[group('extension')]
test:
	npm run test

# Run unit tests only (compile + mocha + @verba/core tests)
[group('extension')]
test-unit:
	npm run test:unit

# Package the extension as a .vsix
[group('extension')]
package:
	npm run package:vsix

# Package and install the extension locally into VS Code
[group('extension')]
install-local:
	npm run install:local

# ─── macOS app (Tauri, M1 skeleton) ────────────────────────────────────────────
# apps/macos — reuses @verba/core; build not yet verified in CI (see apps/macos/README.md).

# The macOS app imports @verba/core's COMPILED output (package "main" →
# dist/index.js), not src/, and `tauri dev`/`build` do not rebuild it. Every
# macos-* recipe depends on this so they never run against a stale dist (which
# manifests as e.g. a dead hotkey after @verba/core changed).
#
# Compile @verba/core to dist/ (macOS app imports the built output, not src/)
[group('macos')]
compile-core:
	npm run compile:core

# Run the native app (builds @verba/core, starts vite, launches Tauri). The raw
# dev binary has no bundled verba-mcp, so `mcp.autoStart` does nothing here; use
# `just mcp-http` or `just macos-build`.
[group('macos')]
macos-dev: compile-core
	cd apps/macos && npm run tauri dev

# The signing identity is personal and never committed. It comes from the
# `APPLE_SIGNING_IDENTITY` env var (read natively by the Tauri bundler) or, if
# unset, from the git-ignored file `apps/macos/.signing-identity` (one line: the
# certificate name or its SHA-1 from `security find-identity -v -p codesigning`).
# A stable signature keeps TCC grants (Input Monitoring, Accessibility,
# Microphone) and Keychain access across rebuilds; an ad-hoc build gets a new
# cdhash every time and macOS forgets them. Without an identity the build falls
# back to ad-hoc signing and warns (before and after the build). A signed build
# is checked afterwards for the expected signer and the microphone entitlement
# (without it the app records silence under Hardened Runtime). See
# docs/macos/installation.md.
#
# The app also ships verba-mcp (VERBA-44): apps/macos/scripts/stage-mcp.sh
# bundles packages/mcp into one cli.cjs and copies the current `node` (or
# $VERBA_MCP_NODE), which must be Node >= 24 and not the odd line 25, else the
# build stops (VERBA-56); signed with the same identity (ad-hoc without one)
# and only NodeEntitlements.plist; `tauri build --config` puts both into
# Verba.app. Every build checks that both files are in the app, that the node
# has allow-jit and no wider entitlement, and that it starts the bundled
# server; a signed build is also checked for the node's signer and for an
# intact app seal (`codesign --verify --deep --strict`).
#
# Build the native app bundle (.app + .dmg), signed with a stable identity if configured, else ad-hoc
[group('macos')]
macos-build: compile-core
	#!/usr/bin/env bash
	set -euo pipefail
	id_file=apps/macos/.signing-identity
	app=apps/macos/src-tauri/target/release/bundle/macos/Verba.app
	mcp_stage=apps/macos/src-tauri/target/mcp-bundle
	adhoc_warning() {
	  echo "warning: no signing identity (APPLE_SIGNING_IDENTITY or $id_file)." >&2
	  echo "warning: built AD-HOC signed — macOS forgets Input Monitoring, Accessibility," >&2
	  echo "warning: Microphone and Keychain access after every rebuild. See docs/macos/installation.md." >&2
	}
	trim() { tr -d '\r\n' | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//'; }
	identity="$(printf '%s' "${APPLE_SIGNING_IDENTITY:-}" | trim)"
	if [ -z "$identity" ] && [ -f "$id_file" ]; then
	  identity="$(trim < "$id_file")"
	  if [ -z "$identity" ]; then
	    echo "error: $id_file exists but is empty. Put one identity on one line, or delete the file to build ad-hoc." >&2
	    exit 1
	  fi
	fi
	signer=""
	if [ -n "$identity" ]; then
	  if ! ids="$(security find-identity -v -p codesigning)"; then
	    echo "error: 'security find-identity -v -p codesigning' failed (locked or unreadable keychain?)." >&2
	    exit 1
	  fi
	  # One line per distinct certificate: the same certificate in two keychains
	  # is listed twice with the same SHA-1 and must not count as ambiguous.
	  if [[ "$identity" =~ ^[0-9A-Fa-f]{40}$ ]]; then
	    matches="$(grep -iE "^[[:space:]]*[0-9]+\) $identity \"" <<< "$ids" | awk '!seen[$2]++' || true)"
	  else
	    matches="$(grep -F "\"$identity\"" <<< "$ids" | awk '!seen[$2]++' || true)"
	  fi
	  count="$(grep -c . <<< "$matches" || true)"
	  if [ "$count" -eq 0 ]; then
	    echo "error: signing identity \"$identity\" is not a valid codesigning identity in your keychain." >&2
	    echo "       List valid ones with: security find-identity -v -p codesigning" >&2
	    exit 1
	  elif [ "$count" -gt 1 ]; then
	    echo "error: signing identity \"$identity\" is ambiguous ($count certificates); use its SHA-1 instead." >&2
	    exit 1
	  fi
	  signer="$(sed -E 's/^[^"]*"(.*)"[^"]*$/\1/' <<< "$matches")"
	  echo "Signing Verba.app with: $signer"
	  export APPLE_SIGNING_IDENTITY="$identity"
	else
	  adhoc_warning
	fi
	apps/macos/scripts/stage-mcp.sh "$mcp_stage" "$identity"
	mcp_conf="$(cd "$mcp_stage" && pwd)/tauri.mcp.conf.json"
	(cd apps/macos && npm run tauri -- build --config "$mcp_conf")
	# Bundled verba-mcp, checked for signed and ad-hoc builds alike: both files
	# present, node carries allow-jit and none of Node's wider entitlements, and
	# the copy inside the app really starts the bundled server.
	node="$app/Contents/MacOS/verba-mcp-node"
	server="$app/Contents/Resources/verba-mcp/cli.cjs"
	for f in "$node" "$server"; do
	  if [ ! -f "$f" ]; then
	    echo "error: $f is missing from the app bundle." >&2
	    exit 1
	  fi
	done
	if ! node_ent="$(codesign -d --entitlements - --xml "$node" 2>&1)"; then
	  echo "error: codesign could not read the entitlements of the bundled node $node:" >&2
	  echo "$node_ent" >&2
	  exit 1
	fi
	if ! grep -qF "com.apple.security.cs.allow-jit" <<< "$node_ent"; then
	  echo "error: the bundled node lacks com.apple.security.cs.allow-jit — it would abort at startup." >&2
	  exit 1
	fi
	for forbidden in allow-dyld-environment-variables disable-library-validation allow-unsigned-executable-memory disable-executable-page-protection get-task-allow device.audio-input; do
	  if grep -qF "$forbidden" <<< "$node_ent"; then
	    echo "error: the bundled node carries the entitlement $forbidden; only NodeEntitlements.plist is allowed." >&2
	    exit 1
	  fi
	done
	if ! smoke="$("$node" "$server" --version 2>&1)"; then
	  echo "error: the bundled verba-mcp does not start:" >&2
	  echo "$smoke" >&2
	  exit 1
	fi
	if [ -z "$signer" ]; then
	  adhoc_warning
	  exit 0
	fi
	# Capture first, then grep: `cmd | grep -q` under pipefail can fail with
	# SIGPIPE when grep exits on the first match. A failing codesign is reported
	# with its own output instead of a misleading "not signed" message.
	if ! sig_info="$(codesign -dvv "$app" 2>&1)"; then
	  echo "error: codesign could not read the signature of $app:" >&2
	  echo "$sig_info" >&2
	  exit 1
	fi
	if ! entitlements="$(codesign -d --entitlements - --xml "$app" 2>&1)"; then
	  echo "error: codesign could not read the entitlements of $app:" >&2
	  echo "$entitlements" >&2
	  exit 1
	fi
	if ! grep -qxF "Authority=$signer" <<< "$sig_info"; then
	  echo "error: $app is not signed by \"$signer\" (check: codesign -dvv \"$app\")." >&2
	  exit 1
	fi
	if ! grep -qF "com.apple.security.device.audio-input" <<< "$entitlements"; then
	  echo "error: $app lacks the com.apple.security.device.audio-input entitlement — the microphone would record silence." >&2
	  exit 1
	fi
	if ! node_info="$(codesign -dvv "$node" 2>&1)"; then
	  echo "error: codesign could not read the signature of the bundled node $node:" >&2
	  echo "$node_info" >&2
	  exit 1
	fi
	if ! grep -qxF "Authority=$signer" <<< "$node_info"; then
	  echo "error: the bundled node is not signed by \"$signer\" (check: codesign -dvv \"$node\")." >&2
	  exit 1
	fi
	if ! seal="$(codesign --verify --deep --strict "$app" 2>&1)"; then
	  echo "error: the signature of $app does not verify:" >&2
	  echo "$seal" >&2
	  exit 1
	fi
	# Notarization (VERBA-10) rejects any Mach-O without Hardened Runtime or a
	# secure timestamp. Check every one in the bundle, not only the two known
	# ones, so a library that whisper.cpp or Tauri add later is caught here
	# rather than by Apple's notary service. codesign adds the timestamp by
	# itself for Developer ID certificates only (Tauri never passes
	# --timestamp), so it is required for those; a local Apple Development
	# build has none and is not notarized.
	need_timestamp=false
	case "$signer" in "Developer ID Application:"*) need_timestamp=true ;; esac
	# The file list is collected first: a failing `find` inside `< <(…)` would
	# go unnoticed and the loop would check nothing.
	if ! bundle_files="$(find "$app" -type f -print0 | tr '\0' '\n')"; then
	  echo "error: could not list the files of $app." >&2
	  exit 1
	fi
	macho_count=0
	while IFS= read -r f; do
	  # No `file | grep -q` pipe: under pipefail a SIGPIPE would skip the file.
	  if ! kind="$(file -b "$f")"; then
	    echo "error: \`file\` failed on $f." >&2
	    exit 1
	  fi
	  [[ "$kind" == *Mach-O* ]] || continue
	  macho_count=$((macho_count + 1))
	  if ! info="$(codesign -dvv "$f" 2>&1)"; then
	    echo "error: codesign could not read the signature of $f:" >&2
	    echo "$info" >&2
	    exit 1
	  fi
	  if ! grep -qE '^CodeDirectory .*flags=0x[0-9a-f]+\(.*runtime' <<< "$info"; then
	    echo "error: $f is not signed with Hardened Runtime; notarization would reject it." >&2
	    exit 1
	  fi
	  if $need_timestamp && ! grep -q '^Timestamp=' <<< "$info"; then
	    echo "error: $f has no secure timestamp; notarization would reject it." >&2
	    exit 1
	  fi
	done <<< "$bundle_files"
	# At least the app binary and the bundled node.
	if [ "$macho_count" -lt 2 ]; then
	  echo "error: found only $macho_count Mach-O file(s) in $app; expected the app binary and verba-mcp-node." >&2
	  exit 1
	fi
	echo "Verified: $app signed by \"$signer\" with the audio-input entitlement; bundled verba-mcp node signed with allow-jit only; every Mach-O has Hardened Runtime (and, for Developer ID, a secure timestamp)."

# Type-check the macOS frontend against @verba/core
[group('macos')]
macos-typecheck: compile-core
	cd apps/macos && npm run typecheck

# ─── MCP server (packages/mcp, verba-mcp) ─────────────────────────────────────
# The macOS app starts its bundled verba-mcp with `mcp.autoStart: true`;
# `just macos-build` puts it into Verba.app (see apps/macos/scripts/stage-mcp.sh).

# Compile @verba/core and @verba/mcp
[group('mcp')]
mcp-compile:
	npm run compile:mcp

# Run the MCP server unit tests
[group('mcp')]
mcp-test:
	npm run test:mcp

# Run verba-mcp on stdio (what `claude mcp add verba -- node <repo>/packages/mcp/dist/cli.js` starts)
[group('mcp')]
mcp-stdio: mcp-compile
	node packages/mcp/dist/cli.js

# Run verba-mcp over HTTP on 127.0.0.1 (bearer token in ~/.config/verba/mcp-token)
[group('mcp')]
mcp-http port="7311": mcp-compile
	node packages/mcp/dist/cli.js --http --port {{port}}

# ─── Coverage ─────────────────────────────────────────────────────────────────

# Coverage for @verba/core (c8; gate ≥90% lines/functions/statements, ≥85% branches).
[group('coverage')]
coverage-core:
	npm --workspace @verba/core run test:coverage

# Coverage for the VS Code extension logic (c8; gate ≥90% lines/functions/statements,
# ≥85% branches). Excludes the entry point, WebView panels and ffmpeg/status-bar
# glue — those are exercised by the integration suite and manual UAT, not unit tests.
[group('coverage')]
coverage-vscode: compile-core
	npm run test:coverage

# Coverage for the macOS TS host logic (c8; same gate). Excludes Tauri/DOM glue
# (main, wiring, ui, hud and the thin IPC-wrapper adapters).
[group('coverage')]
coverage-macos: compile-core
	npm --workspace @verba/macos run test:coverage

# Coverage for the macOS Rust backend (cargo-llvm-cov). Pure-FFI files
# (cpal / Tauri window·menu·tray·store / keyring) are ignored — they are verified
# by UAT, not unit tests. Reports decision-logic coverage; no hard gate, because
# Rust interleaves logic with FFI in the same files (a 90% line gate would need a
# logic/FFI split first). The pure logic (classify, herdr/config parsing, query
# params, URL allow-list, clipboard sequencing) is unit-tested.
[group('coverage')]
coverage-rust:
	cd apps/macos/src-tauri && cargo llvm-cov --ignore-filename-regex '(audio|hud|lib|main|secret|store|menu|tray)\.rs$'

# Run every coverage suite (TS gates enforced; Rust is report-only).
[group('coverage')]
coverage: coverage-core coverage-vscode coverage-macos coverage-rust

# ─── Docs ───────────────────────────────────────────────────────────────────────

# Build documentation (mkdocs, strict mode)
[group('docs')]
docs:
	mkdocs build --strict

# Serve documentation locally with live reload
[group('docs')]
docs-serve:
	mkdocs serve

# ─── Clean ────────────────────────────────────────────────────────────────────

# Remove all build artifacts (extension, core, macOS, docs) — keeps node_modules.
# Note: also drops apps/macos/src-tauri/target, so the next macos-* triggers a
# full Rust rebuild (slow). Dependencies stay; no re-install needed.
[group('clean')]
clean:
	rm -rf out dist dist-test .vscode-test site *.vsix
	rm -rf packages/core/dist
	rm -rf apps/macos/dist apps/macos/src-tauri/target

# Full reset — also remove every node_modules. Re-run `just install` afterwards.
[group('clean')]
clean-all: clean
	rm -rf node_modules packages/core/node_modules apps/macos/node_modules
