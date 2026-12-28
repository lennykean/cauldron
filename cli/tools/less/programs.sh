#!/bin/sh
# Prints the folder with GNU less for wosix. Its contents belong in /opt/cauldron. If it is not
# there, this builds it first. All worktrees share the result, in .cache/wosix-less.
set -eu
cd "$(dirname "$0")"
. ../../../tools/env.sh
. ../curl/archive.sh
library=$(sh ../../../kernel/libc/sysroot.sh)
key=$({ find . -type f ! -name programs.sh ! -name README.md ! -path './test/*' | sort | xargs shasum -a 256; echo "$library"; wasm-opt --version; } | shasum -a 256 | cut -c 1-16)
folder=$CAULDRON_MAIN/.cache/wosix-less/$key
if [ ! -d "$folder" ]; then
  echo "Building less for wosix" >&2
  . ./VERSION
  sources=$(archive "$url" "$sha256")
  mkdir -p "$(dirname "$folder")"
  sh ./build.sh "$sources" "$library" "$folder.$$" >&2
  # Somebody else may have been faster.
  if [ -d "$folder" ]; then rm -rf "$folder.$$"; else mv "$folder.$$" "$folder"; fi
fi
echo "$folder"
