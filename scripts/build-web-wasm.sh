#!/usr/bin/env bash
# Reproducibly compile the open-source Quiet GPUI WASM Web Client (web/build-cloud.sh)
# from pinned s1dashu/quiet-md inside an isolated rust:1.100.1-bookworm Docker container.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
UPSTREAM_COMMIT="bdbc1464d0a0134d08ebf7ad3fdbd36a5b0e04b3"
VERSION="0.2.20"
SRC_DIR="${QUIET_UPSTREAM_DIR:-$ROOT/.cache/quiet-md-src}"
CARGO_CACHE="${QUIET_CARGO_CACHE:-$ROOT/.cache/cargo}"
TARGET_CACHE="${QUIET_TARGET_CACHE:-$ROOT/.cache/target}"
OUT_DIR="$ROOT/.cache/web-public-${VERSION}"
TARBALL="$ROOT/.cache/quiet-web-v${VERSION}.tar.gz"

mkdir -p "$ROOT/.cache" "$CARGO_CACHE" "$TARGET_CACHE" "$OUT_DIR"

if [ ! -d "$SRC_DIR/.git" ]; then
  git clone --depth 1 https://github.com/s1dashu/quiet-md.git "$SRC_DIR"
fi
if ! git -C "$SRC_DIR" rev-parse --verify "${UPSTREAM_COMMIT}^{commit}" >/dev/null 2>&1; then
  git -C "$SRC_DIR" fetch --depth 1 origin "$UPSTREAM_COMMIT"
fi
git -C "$SRC_DIR" sparse-checkout disable 2>/dev/null || true
git -C "$SRC_DIR" checkout --detach "$UPSTREAM_COMMIT"

WB_VER=$(grep -A1 '^name = "wasm-bindgen"$' "$SRC_DIR/Cargo.lock" | sed -n 's/version = "\(.*\)"/\1/p')
echo "[build-web-wasm] commit=${UPSTREAM_COMMIT:0:12} wasm-bindgen=${WB_VER}"

rm -rf "$OUT_DIR"
mkdir -p "$OUT_DIR"

docker run --rm \
  -v "$SRC_DIR:/src" \
  -v "$OUT_DIR:/out" \
  -v "$CARGO_CACHE:/usr/local/cargo/registry" \
  -v "$TARGET_CACHE:/target" \
  -e CARGO_TARGET_DIR=/target \
  -e WB_VER="$WB_VER" \
  -e FAST="${FAST:-}" \
  rust:1.100.1-bookworm \
  bash -euxo pipefail -c '
    apt-get update
    DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends binaryen brotli python3 zsh ca-certificates curl
    rustup target add wasm32-unknown-unknown
    WB_BIN="/target/wasm-bindgen-${WB_VER}/wasm-bindgen"
    if [ ! -x "$WB_BIN" ]; then
      mkdir -p "/target/wasm-bindgen-${WB_VER}"
      WB_URL="https://github.com/rustwasm/wasm-bindgen/releases/download/${WB_VER}/wasm-bindgen-${WB_VER}-x86_64-unknown-linux-musl.tar.gz"
      if curl -fLsS "$WB_URL" | tar -xz --strip-components=1 -C "/target/wasm-bindgen-${WB_VER}"; then
        echo "Downloaded prebuilt wasm-bindgen ${WB_VER}"
      else
        cargo install --locked wasm-bindgen-cli --version "${WB_VER}" --root "/target/wb-install-${WB_VER}"
        cp "/target/wb-install-${WB_VER}/bin/wasm-bindgen" "$WB_BIN"
      fi
    fi
    WASM_BINDGEN="$WB_BIN" /src/web/build-cloud.sh /out
    chown -R '"$(id -u):$(id -g)"' /out
  '

test -f "$OUT_DIR/index.html"
test -f "$OUT_DIR/sw.js"
test -d "$OUT_DIR/a"
test -d "$OUT_DIR/z"

tar -C "$OUT_DIR" -czf "$TARBALL" .
ls -lh "$TARBALL"
sha256sum "$TARBALL"
