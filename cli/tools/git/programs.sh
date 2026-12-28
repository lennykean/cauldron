#!/bin/sh
# Prints the folder with git for wosix. Its contents belong in /opt/cauldron. If it is not
# there, this builds it first, in about three minutes. All worktrees share the result, in
# .cache/wosix-git. A change to the C library, to the libraries, to our options or to a patch
# makes a new folder.
set -eu
cd "$(dirname "$0")"
. ../../../tools/env.sh
. ../curl/archive.sh
library=$(sh ../../../kernel/libc/sysroot.sh)
libraries=$(sh ../curl/libraries.sh)
key=$({ find . -type f ! -name programs.sh ! -name README.md ! -path './test/*' | sort | xargs shasum -a 256; echo "$library $libraries"; wasm-opt --version; } | shasum -a 256 | cut -c 1-16)
folder=$CAULDRON_MAIN/.cache/wosix-git/$key
if [ ! -d "$folder" ]; then
  echo "Building git for wosix" >&2
  . ./VERSION
  sources=$(archive "$url" "$sha256")
  mkdir -p "$(dirname "$folder")"
  sh ./build.sh "$sources" "$library" "$libraries" "$folder.$$" >&2
  # Somebody else may have been faster.
  if [ -d "$folder" ]; then rm -rf "$folder.$$"; else mv "$folder.$$" "$folder"; fi
fi
echo "$folder"
