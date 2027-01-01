#!/usr/bin/env bash
# Fetch pinned upstream Quiet self-hosted worker (s1dashu/quiet-md) and prebuilt offline
# GPUI WASM Web Client tarball, wire the native Node/SQLite/FS runtime, and install `ws`
# into ./content for LazyCat LPK packaging.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
CACHE="$ROOT/.cache"
OUT="$ROOT/content"

UPSTREAM_COMMIT="bdbc1464d0a0134d08ebf7ad3fdbd36a5b0e04b3"
WEB_VERSION="0.2.20"
WEB_TARBALL_URL="https://github.com/amoretzttiz-lzc/quiet-sync-lazycat/releases/download/web-v${WEB_VERSION}/quiet-web-v${WEB_VERSION}.tar.gz"
WEB_TARBALL_SHA256="4babff2cf5c5357314bc7d130f151f4bc9f4239c720cffbf9adbe66a6e8fe06f"

mkdir -p "$CACHE" "$ROOT/dist"

# 1. Upstream self-hosted sync worker (cloud/selfhost/worker.js)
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

# 2. Offline GPUI WASM Web Client bundle (built from s1dashu/quiet-md via scripts/build-web-wasm.sh)
WEB_TARBALL="${QUIET_WEB_TARBALL:-$CACHE/quiet-web-v${WEB_VERSION}.tar.gz}"
if [ ! -f "$WEB_TARBALL" ] || ! echo "${WEB_TARBALL_SHA256}  ${WEB_TARBALL}" | sha256sum -c - >/dev/null 2>&1; then
  if [ "${BUILD_WEB_FROM_SOURCE:-0}" = "1" ]; then
    bash "$ROOT/scripts/build-web-wasm.sh"
  else
    curl -fLsS --retry 3 --retry-delay 2 "$WEB_TARBALL_URL" -o "${WEB_TARBALL}.partial"
    mv "${WEB_TARBALL}.partial" "$WEB_TARBALL"
  fi
fi
echo "${WEB_TARBALL_SHA256}  ${WEB_TARBALL}" | sha256sum -c -

rm -rf "$OUT"
mkdir -p "$OUT/app" "$OUT/app/web"

cp "$ROOT/src/package.json" "$OUT/app/package.json"
cp "$ROOT/src/cf-workers-shim.mjs" "$OUT/app/cf-workers-shim.mjs"
cp "$ROOT/src/sqlite-d1.mjs" "$OUT/app/sqlite-d1.mjs"
cp "$ROOT/src/fs-r2.mjs" "$OUT/app/fs-r2.mjs"
cp "$ROOT/src/do-runtime.mjs" "$OUT/app/do-runtime.mjs"
cp "$ROOT/src/web-static.mjs" "$OUT/app/web-static.mjs"
cp "$ROOT/src/server.mjs" "$OUT/app/server.mjs"

# Extract verified offline GPUI WASM web client assets into content/app/web/
tar -xzf "$WEB_TARBALL" -C "$OUT/app/web"
test -f "$OUT/app/web/index.html"
test -f "$OUT/app/web/sw.js"

# Rewrite ONLY the Cloudflare virtual module import specifier to our local base-class shim.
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
