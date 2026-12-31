#!/bin/sh
# Builds the browser's end of the link into build/bridge-client.wasm, with the tools of this project.
#   bridge/client/build.sh
# NAMES=1 keeps the names of functions, for profiles.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
cd "$here"
. ../../tools/env.sh
out=$here/build
mkdir -p "$out"

# Checksums are faster with SIMD, which every browser has that can run containers.
export RUSTFLAGS="-Ctarget-feature=+simd128"
[ -z "${NAMES:-}" ] || export CARGO_PROFILE_RELEASE_STRIP=none
# Only this build makes a library for JavaScript. The rest of the workspace has no use for one.
# WASI lets rustls use the page's clock and crypto.getRandomValues without JS bindings.
cargo rustc --locked --release --quiet -j3 --lib --crate-type cdylib --target wasm32-wasip1
work=$(mktemp "$out/bridge-client.XXXXXX")
trap 'rm -f "$work"' EXIT
wasm-opt -O3 ${NAMES:+-g} --enable-simd --enable-bulk-memory --enable-bulk-memory-opt --enable-sign-ext \
  --enable-mutable-globals --enable-nontrapping-float-to-int --enable-reference-types --enable-multivalue \
  ../target/wasm32-wasip1/release/bridge_client.wasm -o "$work"
chmod 644 "$work"
mv "$work" "$out/bridge-client.wasm"
