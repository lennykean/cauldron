#!/bin/sh
# Prints the folder with our C library for wasm. If it is not there, this builds it
# first, in less than a minute and without Docker.
#   $(kernel/libc/sysroot.sh)/bin/wosix-cc hello.c -o hello.wasm
# All worktrees share the result, in .cache/wosix-sysroot. A change to the library
# makes a new folder.
set -eu
cd "$(dirname "$0")"
. ../../tools/env.sh
key=$({ find . ../wosix/wosix.h -type f ! -name sysroot.sh | sort | xargs shasum -a 256; clang --version; } | shasum -a 256 | cut -c 1-16)
sysroot=$CAULDRON_MAIN/.cache/wosix-sysroot/$key
if [ ! -d "$sysroot" ]; then
  echo "Building the C library for wasm" >&2
  . ./VERSION
  downloads=$CAULDRON_MAIN/.cache/downloads
  archive=$downloads/musl-$version.tar.gz
  mkdir -p "$downloads" "$(dirname "$sysroot")"
  if [ ! -f "$archive" ]; then
    curl -fsSL -o "$archive.$$" "$url"
    mv "$archive.$$" "$archive"
  fi
  sh ./build.sh "$downloads" "$sysroot.$$" >&2
  # Somebody else may have been faster.
  if [ -d "$sysroot" ]; then rm -rf "$sysroot.$$"; else mv "$sysroot.$$" "$sysroot"; fi
fi
echo "$sysroot"
