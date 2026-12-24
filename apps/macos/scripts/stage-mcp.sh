#!/usr/bin/env bash
# Stages the MCP server for the Verba.app bundle (VERBA-44); called by
# `just macos-build` from the repo root, before `tauri build`.
#
#   apps/macos/scripts/stage-mcp.sh <out-dir> [signing-identity]
#
# Writes to <out-dir>:
#   cli.cjs                one-file esbuild bundle of packages/mcp (no node_modules)
#   verba-mcp-node         Node runtime, thinned to the host architecture and
#                          signed (Hardened Runtime, NodeEntitlements.plist only)
#                          with the given identity, or ad-hoc without one
#   tauri.mcp.conf.json    `bundle.macOS.files` for `tauri build --config`
#
# The source node is $VERBA_MCP_NODE, else `node` on PATH. It must be at least
# Node 24 (`min_major` below) and not an odd release line before Node 27, i.e.
# not 25 (VERBA-56): this process gets the API keys over stdin and runs with
# Verba's TCC grants, so a Node without security fixes must not end up in the
# app. Tauri copies
# `bundle.macOS.files` verbatim and does not re-sign them, so the signature made
# here is the one in the app (the recipe checks the bundled node's entitlements
# after every build, its signer only for signed builds).
set -euo pipefail

out="${1:?usage: stage-mcp.sh <out-dir> [signing-identity]}"
identity="${2:-}"
# Lowest Node major accepted for the bundled runtime: a supported LTS line
# (24 "Krypton", maintenance until 2028-04). Raise it when 24 reaches end of life
# and keep in step: `engines` in packages/mcp/package.json (and its copy in
# package-lock.json), docs/mcp-server.md, docs/macos/installation.md, the
# macos-build comment in justfile, and MIN_NODE_MAJOR / LAST_ODD_ONLY_MAJOR in
# apps/macos/src-tauri/src/mcp_host.rs (the app's own start check, same rule).
# Only the major is checked, not the patch level: keep the build machine's Node
# on the latest release of its line.
# Up to Node 26 only even majors became LTS; odd ones (25) ended after about
# eight months. From Node 27 on every major becomes LTS (nodejs.org, "Evolving
# the Node.js Release Schedule"), so the odd-line check stops at 27.
last_odd_only_major=27
min_major=24
here="$(cd "$(dirname "$0")" && pwd)"
entitlements="$here/../src-tauri/NodeEntitlements.plist"

rm -rf "$out"
mkdir -p "$out"
out="$(cd "$out" && pwd)"

# 1. verba-mcp as one CommonJS file: the app ships no node_modules.
./node_modules/.bin/esbuild packages/mcp/src/cli.ts \
  --bundle --platform=node --target=node$min_major --format=cjs \
  --outfile="$out/cli.cjs" --log-level=warning

# 2. The Node runtime: a real Mach-O file, not a version-manager shim script.
src="${VERBA_MCP_NODE:-$(command -v node || true)}"
if [ -z "$src" ]; then
  echo "error: no node found; install an LTS Node >= $min_major or set VERBA_MCP_NODE." >&2
  exit 1
fi
src="$(readlink -f "$src")"
if ! file -b "$src" | grep -q 'Mach-O'; then
  echo "error: $src is not a Mach-O executable (a shim?); set VERBA_MCP_NODE to the real node binary." >&2
  exit 1
fi
version="$("$src" --version)"
# Releases only: an alpha, rc or nightly (v27.0.0-alpha.1) has no security
# support and would otherwise pass as its major.
if ! [[ "$version" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  echo "error: $src is Node $version, not a release version; the bundled verba-mcp needs an LTS Node >= $min_major." >&2
  echo "       Install one, or set VERBA_MCP_NODE to its binary (with mise: VERBA_MCP_NODE=\"\$(mise where node@$min_major)/bin/node\")." >&2
  exit 1
fi
major="${version#v}"
major="${major%%.*}"
if ! [[ "$major" =~ ^[0-9]+$ ]] || [ "$major" -lt "$min_major" ]; then
  echo "error: $src is Node $version; the bundled verba-mcp needs an LTS Node >= $min_major." >&2
  echo "       Install one, or set VERBA_MCP_NODE to its binary (with mise: VERBA_MCP_NODE=\"\$(mise where node@$min_major)/bin/node\")." >&2
  exit 1
fi
if [ "$major" -lt "$last_odd_only_major" ] && [ $((major % 2)) -ne 0 ]; then
  echo "error: $src is Node $version, an odd release line that never becomes LTS; the bundled verba-mcp needs an LTS Node >= $min_major." >&2
  echo "       Install one, or set VERBA_MCP_NODE to its binary (with mise: VERBA_MCP_NODE=\"\$(mise where node@$min_major)/bin/node\")." >&2
  exit 1
fi
arch="$(uname -m)"
node="$out/verba-mcp-node"
archs="$(lipo -archs "$src")"
if [ "$archs" = "$arch" ]; then
  cp "$src" "$node"
elif [[ " $archs " == *" $arch "* ]]; then
  lipo "$src" -thin "$arch" -output "$node"
else
  echo "error: $src has no $arch slice (has: $archs)." >&2
  exit 1
fi
chmod 755 "$node"

# 3. Sign: Hardened Runtime with exactly NodeEntitlements.plist (allow-jit).
# Replaces Node's own signature and its far wider entitlements.
codesign --force --options runtime --entitlements "$entitlements" \
  --sign "${identity:--}" "$node"

# 4. Smoke test the signed copy: loading cli.cjs runs V8 under Hardened
# Runtime, which aborts without allow-jit (and catches a broken bundle).
if ! smoke="$("$node" "$out/cli.cjs" --version 2>&1)"; then
  echo "error: the signed node could not run cli.cjs:" >&2
  echo "$smoke" >&2
  exit 1
fi

cat > "$out/tauri.mcp.conf.json" <<EOF
{
  "bundle": {
    "macOS": {
      "files": {
        "MacOS/verba-mcp-node": "$node",
        "Resources/verba-mcp/cli.cjs": "$out/cli.cjs"
      }
    }
  }
}
EOF
signed_by="${identity:+with $identity}"
echo "Staged verba-mcp (Node $version, $arch, signed ${signed_by:-ad-hoc}) in $out"
