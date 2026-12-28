#!/bin/sh
# Prints the folder with BusyBox for wasm: busybox.wasm, busybox.wasm.links and
# sh.wasm. If it is not there, this builds it first, in about two minutes.
# All worktrees share the result, in .cache/wosix-busybox. A change to the C library, to
# our options or to a patch makes a new folder.
set -eu
cd "$(dirname "$0")"
. ../../tools/env.sh
library=$(sh ../libc/sysroot.sh)
key=$({ find . -type f ! -name programs.sh | sort | xargs shasum -a 256; echo "$library"; wasm-opt --version; } | shasum -a 256 | cut -c 1-16)
folder=$CAULDRON_MAIN/.cache/wosix-busybox/$key
if [ ! -d "$folder" ]; then
  echo "Building BusyBox for wasm" >&2
  . ./VERSION
  downloads=$CAULDRON_MAIN/.cache/downloads
  archive=$downloads/busybox-$version.tar.bz2
  mkdir -p "$downloads" "$(dirname "$folder")"
  if [ ! -f "$archive" ]; then
    curl -fsSL -o "$archive.$$" "$url"
    mv "$archive.$$" "$archive"
  fi
  sh ./build.sh "$downloads" "$library" "$folder.$$" >&2
  # Somebody else may have been faster.
  if [ -d "$folder" ]; then rm -rf "$folder.$$"; else mv "$folder.$$" "$folder"; fi
fi
echo "$folder"
