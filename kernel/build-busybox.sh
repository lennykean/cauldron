#!/bin/sh
# Puts BusyBox for wasm into build/: busybox.wasm with all tools, the links to them in
# busybox.wasm.links, and the shell in sh.wasm.
set -eu
cd "$(dirname "$0")"
programs=$(sh busybox/programs.sh)
mkdir -p build
cp "$programs"/* build/
