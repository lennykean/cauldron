#!/bin/sh
# Prints the folder with Node's own source. Downloads the official release if it is not there, and checks its digest.
# All worktrees share it. data/node-24.json describes the same version.
set -eu
cd "$(dirname "$0")"
. ../tools/env.sh
. ../cli/tools/curl/archive.sh
version=24.24.0
# Another list of files makes another folder.
source=$CAULDRON_MAIN/.cache/node-source/$version-$(shasum -a 256 source.sh | cut -c 1-8)
if [ ! -d "$source" ]; then
  # From https://nodejs.org/dist/v24.24.0/SHASUMS256.txt
  archive=$(archive "https://nodejs.org/dist/v$version/node-v$version.tar.xz" 8ee4652b61182ed3770d20d2d2e3ac9cdab571328ebd3f0289359ae2392fbbdd)
  trap 'rm -rf "$source.$$"' EXIT
  mkdir -p "$source.$$"
  # Without V8 and most of the C++, which we do not use. The two files of src/ have the certificates that Node trusts,
  # and the keys that it trusts in no case.
  from=node-v$version
  deps=$from/deps
  tar -xJf "$archive" -C "$source.$$" --strip-components 1 "$from/LICENSE" "$from/lib" "$deps/acorn" "$deps/amaro" \
    "$deps/brotli" "$deps/llhttp" "$deps/minimatch" "$deps/openssl/openssl" "$deps/undici" "$deps/zlib" \
    "$from/src/node_root_certs.h" "$from/src/crypto/crypto_context.cc"
  if [ -d "$source" ]; then rm -rf "$source.$$"; else mv "$source.$$" "$source"; fi
fi
echo "$source"
