#!/bin/sh
# Builds the C library: musl, with our patches and our files for wasm. Works in the
# toolchain container and on a Mac. The result is a folder with headers and libraries that
# wosix-cc uses.
#
#   build.sh <folder with musl-*.tar.gz> <output folder>
set -eu
here=$(cd "$(dirname "$0")" && pwd)
downloads=$1
output=$2
. "$here/VERSION"
work=$(mktemp -d)
echo "$sha256  $downloads/musl-$version.tar.gz" | shasum -a 256 --check --status
tar -xzf "$downloads/musl-$version.tar.gz" -C "$work"
cd "$work/musl-$version"
for patch in "$here"/patches/*.patch; do
  patch --quiet --strip=1 --fuzz=0 < "$patch"
done

# What wasm32 has in common with another 32-bit architecture that only knows
# 64-bit times. The numbers of the calls never leave the library.
other=arch/riscv32/bits
cp -r "$here/port/." .
arch=arch/wasm32
cp $other/float.h $other/ipcstat.h $other/msg.h $other/sem.h $other/shm.h $arch/bits/
{
  grep -v riscv $other/syscall.h.in
  printf '#define __NR_newfstatat 79\n#define __NR_fstat 80\n#define __NR_wait4 260\n'
} > $arch/bits/syscall.h.in
cp "$here/../wosix/wosix.h" $arch/wosix.h

cat > config.mak <<END
ARCH = wasm32
CC = clang --target=wasm32-unknown-unknown
AR = llvm-ar
RANLIB = llvm-ranlib
CFLAGS_AUTO = -O2 -pipe -mbulk-memory -mnontrapping-fptoint -mexception-handling
CFLAGS = -fno-strict-aliasing -Wno-everything -Werror=implicit-function-declaration
SHARED_LIBS =
END
make -k -j"${JOBS:-3}" lib/libc.a lib/crt1.o obj/include/bits/alltypes.h obj/include/bits/syscall.h > build.log 2>&1 \
  || { grep -A 4 'error:' build.log | head -100; exit 1; }
rm -rf "$output"
make DESTDIR="$output" prefix= install-headers > /dev/null
mkdir -p "$output/lib" "$output/bin"
cp lib/libc.a lib/crt1.o "$output/lib/"
for name in m rt pthread crypt util resolv dl; do llvm-ar rc "$output/lib/lib$name.a"; done
# Arithmetic that wasm does not have, such as long double. Rust brings the same
# functions, for a PC whose clang has none for wasm.
builtins=$(clang -print-resource-dir)/lib/wasi/libclang_rt.builtins-wasm32.a
[ -f "$builtins" ] || builtins=$(ls "$(rustc --print sysroot)"/lib/rustlib/wasm32-unknown-unknown/lib/libcompiler_builtins-*.rlib)
cp "$builtins" "$output/lib/libcompiler-rt.a"
cp "$here/../wosix/wosix.h" "$output/include/wosix.h"
cp "$here/wosix-cc" "$here/wosix-fork" "$output/bin/"
chmod +x "$output"/bin/*
rm -rf "$work"
