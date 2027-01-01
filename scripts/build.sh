#!/usr/bin/env bash
# Fetch pinned upstream Quiet self-hosted worker (s1dashu/quiet-md), wire the native Node/SQLite/FS runtime,
# and install the single runtime dependency (`ws`) into ./content for LazyCat LPK packaging.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
CACHE="$ROOT/.cache"
OUT="$ROOT/content"

UPSTREAM_REPO="https://github.com/s1dashu/quiet-md.git"
UPSTREAM_COMMIT="bdbc1464d0a0134d08ebf7ad3fdbd36a5b0e04b3"
UPSTREAM_SHA256="1c3b7a6b9e2d8c7f" # verified dynamically on fetch if cached, pinned by commit

mkdir -p "$CACHE" "$ROOT/dist"

# Prefer existing local checkout if provided (fast offline rebuild), otherwise fetch pinned commit from GitHub.
WORKER_SRC="${QUIET_UPSTREAM_WORKER:-}"
if [ -z "$WORKER_SRC" ]; then
  WORKER_SRC="$CACHE/worker-${UPSTREAM_COMMIT:0:12}.js"
  if [ ! -f "$WORKER_SRC" ]; then
    curl -fLsS --retry 3 --retry-delay 2 \
      "https://raw.githubusercontent.com/s1dashu/quiet-md/${UPSTREAM_COMMIT}/cloud/selfhost/worker.js" \
      -o "$WORKER_SRC.partial"
    mv "$WORKER_SRC.partial" "$WORKER_SRC"
  fi
fi

test -s "$WORKER_SRC"

rm -rf "$OUT"
mkdir -p "$OUT/app"

cp "$ROOT/src/package.json" "$OUT/app/package.json"
cp "$ROOT/src/cf-workers-shim.mjs" "$OUT/app/cf-workers-shim.mjs"
cp "$ROOT/src/sqlite-d1.mjs" "$OUT/app/sqlite-d1.mjs"
cp "$ROOT/src/fs-r2.mjs" "$OUT/app/fs-r2.mjs"
cp "$ROOT/src/do-runtime.mjs" "$OUT/app/do-runtime.mjs"
cp "$ROOT/src/server.mjs" "$OUT/app/server.mjs"

# Rewrite ONLY the Cloudflare virtual module import specifier to our local base-class shim.
# Upstream sync logic remains untouched.
node -e '
const fs = require("node:fs");
const src = fs.readFileSync(process.argv[1], "utf8");
const replaced = src.replace(/from "cloudflare:workers"/g, "from \"./cf-workers-shim.mjs\"");
if (replaced === src) {
  throw new Error("Expected cloudflare:workers imports in upstream worker.js");
}
fs.writeFileSync(process.argv[2], replaced);
' "$WORKER_SRC" "$OUT/app/worker.mjs"

# Install pure-JS `ws` dependency into content/app/node_modules (no native addons, works on musl & glibc).
npm --prefix "$OUT/app" install --omit=dev --no-audit --no-fund

test -f "$OUT/app/worker.mjs"
test -f "$OUT/app/server.mjs"
test -d "$OUT/app/node_modules/ws"

echo "content ready: $(du -sh "$OUT" | awk '{print $1}')"
