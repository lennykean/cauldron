#!/bin/sh
# Builds the C library and the programs for the kernel's tests, with the tools of
# this project and without Docker. Those that also run on Linux need Docker, see
# build.mjs.
#   kernel/build-programs.sh [name...]
set -eu
here=$(cd "$(dirname "$0")" && pwd)
cd "$here"
. ../tools/env.sh
out=$here/build
mkdir -p "$out/programs"
sysroot=$(sh libc/sysroot.sh)

# --- The programs -----------------------------------------------------------------
[ $# -gt 0 ] || set -- $(basename -s .c programs/*.c)
for name; do
  source=programs/$name.c
  [ "$out/programs/$name.wasm" -nt "$source" ] && [ "$out/programs/$name.wasm" -nt programs/rt.h ] && continue
  # A program can ask for more options in its first lines.
  flags=$(sed -n 's/^\/\/ build: //p' "$source")
  common="-O2 -Wall -Wextra -Werror -std=c23 $flags"
  if grep -q '^// libc$' "$source"; then
    "$sysroot/bin/wosix-cc" $common -D_GNU_SOURCE "$source" -o "$out/programs/$name.wasm" -Wl,--strip-all
  else
    clang --target=wasm32 $common -nostdlib -ffreestanding -mbulk-memory -Iwosix -Wl,--import-memory \
      -Wl,--no-entry -Wl,--strip-all -Wl,--stack-first "$source" -o "$out/programs/$name.wasm"
  fi
done
RUSTFLAGS="-Clink-arg=--import-memory -Clink-arg=-zstack-size=65536" CARGO_TARGET_DIR="$out/target" \
  cargo build --release --quiet -j3 --manifest-path programs/rust/Cargo.toml --target wasm32-unknown-unknown
cp "$out"/target/wasm32-unknown-unknown/release/rust-*.wasm "$out/programs/"
(cd "$out/programs" && printf '["%s"]' "$(ls *.wasm | sed 's/\.wasm$//' | paste -sd, - | sed 's/,/","/g')") > "$out/programs.json"
