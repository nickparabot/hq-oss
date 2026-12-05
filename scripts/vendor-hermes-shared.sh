#!/usr/bin/env bash
# Vendor @hermes/shared from a pinned hermes-agent commit into src/hermes/shared.
#
#   scripts/vendor-hermes-shared.sh            # (re)vendor at the pinned SHA
#   scripts/vendor-hermes-shared.sh --check    # verify the committed copy matches the pin
#
# The copy is taken with `git archive <sha>`, never from the working tree, so a
# dirty hermes-agent checkout cannot leak into the app. Test files are dropped
# (they need vitest types). Nous's LICENSE is copied next to the code (Legal L-4).
# The package.json gets three extra subpath exports the upstream map omits
# (feasibility §1.2): ./json-rpc-gateway, ./websocket-url, ./gateway-contract.
#
# To bump: change HERMES_TAG/HERMES_SHA below (must match the connector's
# declared range, BRIEF rule 10), run the script, review the diff, run bin/ci.
set -euo pipefail

HERMES_TAG="v0.23.2"
HERMES_SHA="ae2a81ccc00e9b7c06301523e5bb09608397149c"
HERMES_REPO="${HERMES_AGENT_REPO:-$HOME/.hermes/hermes-agent}"

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
DEST_REL="src/hermes/shared"
DEST="$ROOT/$DEST_REL"

mode="write"
[[ "${1:-}" == "--check" ]] && mode="check"

if ! git -C "$HERMES_REPO" cat-file -e "${HERMES_SHA}^{commit}" 2>/dev/null; then
  if [[ "$mode" == "check" ]]; then
    echo "vendor-check: SKIP (hermes-agent repo with $HERMES_SHA not found at $HERMES_REPO)"
    exit 0
  fi
  echo "error: $HERMES_REPO does not contain $HERMES_SHA ($HERMES_TAG)" >&2
  exit 1
fi

tmp="$(mktemp -d "${TMPDIR:-/tmp}/hermes-shared.XXXXXX")"
trap 'rm -rf "$tmp"' EXIT

git -C "$HERMES_REPO" archive "$HERMES_SHA" apps/shared/package.json apps/shared/src LICENSE | tar -x -C "$tmp"

out="$tmp/out"
mkdir -p "$out"
cp -r "$tmp/apps/shared/src" "$out/src"
cp "$tmp/LICENSE" "$out/LICENSE"
find "$out/src" \( -name '*.test.ts' -o -name '*.test-d.ts' -o -name '*.test.tsx' \) -delete

node - "$tmp/apps/shared/package.json" "$out/package.json" <<'NODE'
const fs = require('fs')
const [src, dst] = process.argv.slice(2)
const pkg = JSON.parse(fs.readFileSync(src, 'utf8'))
pkg.exports = {
  ...pkg.exports,
  './json-rpc-gateway': './src/json-rpc-gateway.ts',
  './websocket-url': './src/websocket-url.ts',
  './gateway-contract': './src/gateway-contract.generated.ts'
}
delete pkg.scripts
delete pkg.devDependencies
pkg.license = 'MIT'
fs.writeFileSync(dst, JSON.stringify(pkg, null, 2) + '\n')
NODE

cat > "$out/VENDOR.json" <<JSON
{
  "package": "@hermes/shared",
  "source": "https://github.com/NousResearch/hermes-agent/tree/$HERMES_SHA/apps/shared",
  "tag": "$HERMES_TAG",
  "sha": "$HERMES_SHA",
  "license": "MIT, Copyright (c) 2025 Nous Research (see LICENSE)",
  "changes": [
    "test files removed",
    "package.json: added exports ./json-rpc-gateway, ./websocket-url, ./gateway-contract; dropped scripts and devDependencies; license field set to MIT"
  ],
  "script": "scripts/vendor-hermes-shared.sh"
}
JSON

if [[ "$mode" == "check" ]]; then
  if diff -r "$out" "$DEST" >"$tmp/diff.txt"; then
    echo "vendor-check: OK ($DEST_REL matches $HERMES_TAG $HERMES_SHA)"
  else
    echo "vendor-check: FAIL ($DEST_REL differs from $HERMES_TAG $HERMES_SHA)" >&2
    head -40 "$tmp/diff.txt" >&2
    exit 1
  fi
else
  rm -rf "$DEST"
  mkdir -p "$(dirname "$DEST")"
  cp -r "$out" "$DEST"
  echo "vendored @hermes/shared $HERMES_TAG ($HERMES_SHA) -> $DEST_REL"
fi
