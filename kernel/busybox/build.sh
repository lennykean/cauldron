#!/bin/sh
# Builds BusyBox for wosix, as two programs:
#
#   busybox.wasm   the tools. The links to them are in busybox.wasm.links
#   sh.wasm        the shell, which is ash, as in Alpine
#
# The shell needs fork, and that makes all functions that could be on the stack then
# larger and slower. So the tools do not share a program with it.
#
#   build.sh <folder with busybox-*.tar.bz2> <folder of the C library> <output folder>
#
# BusyBox is under the GPL. These are programs of their own: nothing of BusyBox is in
# the kernel or in the C library.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
downloads=$1
library=$2
output=$3
. "$here/VERSION"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
echo "$sha256  $downloads/busybox-$version.tar.bz2" | shasum -a 256 --check --status
tar -xjf "$downloads/busybox-$version.tar.bz2" -C "$work"
cd "$work/busybox-$version"
for patch in "$here"/patches/*.patch; do
  patch --quiet --strip=1 --fuzz=0 < "$patch"
done
# The help texts contain the time of the build. This is the time of Alpine's.
export SOURCE_DATE_EPOCH=1796118733
mkdir -p "$output"

# compile CONFIG PROGRAM
compile() {
  # Everything off, except for what our list says. The first line for an option counts.
  make HOSTCC=cc allnoconfig > build.log 2>&1
  cat "$here/$1" .config > merged.config
  mv merged.config .config
  yes '' | make HOSTCC=cc oldconfig >> build.log 2>&1
  # Two tools look for this header only if the compiler says that it is for Linux.
  if ! make -j"${JOBS:-3}" CC="$library/bin/wosix-cc" AR=llvm-ar NM=llvm-nm STRIP=true HOSTCC=cc \
    CFLAGS_free.o='-include sys/sysinfo.h' CFLAGS_uptime.o='-include sys/sysinfo.h' \
    busybox_unstripped >> build.log 2>&1; then
    grep -A 4 -E 'error|undefined' build.log | head -100
    exit 1
  fi
  wasm-opt --enable-bulk-memory --enable-nontrapping-float-to-int --enable-sign-ext --enable-mutable-globals \
    --enable-exception-handling --enable-multivalue --enable-reference-types \
    --strip-debug --strip-producers busybox_unstripped -o "$output/$2"
}

compile tools.config busybox.wasm
make HOSTCC=cc busybox.links > /dev/null 2>&1
sort busybox.links > "$output/busybox.wasm.links"
make HOSTCC=cc clean > /dev/null 2>&1
# Scripts can recurse deeply. Memory that the shell does not use costs nothing.
WOSIX_STACK_SIZE=1048576 compile shell.config sh.wasm
