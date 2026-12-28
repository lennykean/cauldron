#!/bin/sh
# Prints the folder with what git needs, compiled for wosix: include/, lib/, and in image/ what
# belongs in /opt/cauldron. If it is not there, this builds it first. All worktrees share the
# result, in .cache/wosix-libraries.
set -eu
cd "$(dirname "$0")"
. ../../../tools/env.sh
. ./archive.sh
library=$(sh ../../../kernel/libc/sysroot.sh)
key=$({ shasum -a 256 VERSIONS archive.sh build.sh curl_config.h patches/*; echo "$library"; } | shasum -a 256 | cut -c 1-16)
folder=$CAULDRON_MAIN/.cache/wosix-libraries/$key
if [ ! -d "$folder" ]; then
  echo "Building curl and its libraries for wosix" >&2
  . ./VERSIONS
  zlib=$(archive "$zlib_url" "$zlib_sha256")
  pcre2=$(archive "$pcre2_url" "$pcre2_sha256")
  mbedtls=$(archive "$mbedtls_url" "$mbedtls_sha256")
  curl=$(archive "$curl_url" "$curl_sha256")
  authorities=$(archive "$authorities_url" "$authorities_sha256")
  mkdir -p "$(dirname "$folder")"
  sh ./build.sh "$library" "$folder.$$" "$zlib" "$pcre2" "$mbedtls" "$curl" "$authorities" >&2
  # Somebody else may have been faster.
  if [ -d "$folder" ]; then rm -rf "$folder.$$"; else mv "$folder.$$" "$folder"; fi
fi
echo "$folder"
