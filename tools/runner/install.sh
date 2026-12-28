#!/bin/bash
# Tools for an Ubuntu x86-64 runner, in its own account. No shell startup files change.
set -euo pipefail
umask 077
cd "$(dirname "$0")/../.."
[ "$(uname -sm)" = "Linux x86_64" ] || { echo "This installer needs Linux x86-64" >&2; exit 1; }
export CAULDRON_MAIN="$HOME/cauldron-runner"
cache="$CAULDRON_MAIN/.cache"
mkdir -p "$cache/tools"
work=$(mktemp -d "$cache/install.XXXXXXXX")
trap 'rm -rf "$work"' EXIT
export TMPDIR=$work NODE_COMPILE_CACHE="$cache/node-compiled"
# Digests from the release SHASUMS256.txt and GitHub's WABT release metadata.
install_archive() {
  local url=$1 sum=$2 destination=$3
  if [ -d "$destination" ]; then return; fi
  curl -qfsSL --proto '=https' --proto-redir '=https' --max-time 300 "$url" -o "$work/archive"
  printf '%s  %s\n' "$sum" "$work/archive" | sha256sum -c -
  mkdir "$work/tool"
  tar -xf "$work/archive" --strip-components=1 -C "$work/tool"
  mv -T "$work/tool" "$destination"
}

install_archive https://nodejs.org/dist/v25.8.1/node-v25.8.1-linux-x64.tar.xz \
  8c13c85f73b1f8e57d5fff0732b3f25880910aafa6d5c811073a2ec7fcd45b4c "$cache/node"
install_archive https://github.com/WebAssembly/wabt/releases/download/1.0.42/wabt-1.0.42-linux-x64.tar.gz \
  84895407a6bbb80e918f33b16b2fb2206021c150b6bc9ff6f761263a745ab131 "$cache/tools/wabt"

export PATH="$cache/node/bin:$cache/tools/wabt/bin:$PATH"
[ "$("$cache/node/bin/node" -v)" = v25.8.1 ]
[ "$("$cache/tools/wabt/bin/wasm-objdump" --version)" = 1.0.42 ]
node -v
wat2wasm --version
# Use the same pinned compilers and browser as the Mac and keep them across jobs.
node tools/setup.ts
export RUSTUP_HOME="$cache/rustup" CARGO_HOME="$cache/cargo"
"$CARGO_HOME/bin/rustc" -vV
browser=$(node tools/chrome.ts)
[ -x "$browser" ]
echo "$browser"
