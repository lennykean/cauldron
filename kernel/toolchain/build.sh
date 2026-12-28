#!/bin/sh
# Builds the C library and the test programs. Runs inside the toolchain container,
# with the kernel folder mounted at /work. Use `npm run build:all` to start it.
set -eu
cd /work
out=build
mkdir -p $out/programs

# Runs a command if one of these files changed since the last time.
if_changed() {
  stamp=$out/$1.stamp
  now=$(find $2 -type f | sort | xargs sha256sum | sha256sum)
  shift 2
  if [ "$now" != "$(cat $stamp 2> /dev/null)" ]; then
    rm -f $stamp
    "$@"
    echo "$now" > $stamp
  fi
}
export CARGO_HOME=/work/$out/cargo CARGO_TARGET_DIR=/work/$out/target CARGO_TERM_COLOR=never

# The kernel and BusyBox are built outside of the container, see build-kernel.sh and
# build-busybox.sh.

# --- The C library ------------------------------------------------------------
if_changed sysroot "libc wosix/wosix.h" sh libc/build.sh /work/$out/downloads /work/$out/sysroot

# --- Test programs ------------------------------------------------------------
for source in programs/*.c; do
  name=$(basename $source .c)
  # A program that says so gets a shared memory, so that a test can look inside.
  flags=$(sed -n 's/^\/\/ build: //p' $source)
  if grep -q '^// libc$' $source; then
    $out/sysroot/bin/wosix-cc -O2 -Wall -Wextra -Werror -std=c23 -D_GNU_SOURCE $flags \
      $source -o $out/programs/$name.wasm -Wl,--strip-all
    continue
  fi
  clang --target=wasm32 -O2 -Wall -Wextra -Werror -std=c23 -nostdlib -ffreestanding -mbulk-memory \
    -Iwosix -Wl,--import-memory -Wl,--no-entry -Wl,--strip-all -Wl,--stack-first $flags $source -o $out/programs/$name.wasm
done
# These run on wosix and on Linux, to compare the two. See test/linux.mjs.
mkdir -p $out/linux
for source in programs/linux/*.c; do
  name=$(basename $source .c)
  options="-O1 -Wall -Wextra -Werror -std=c23"
  $out/sysroot/bin/wosix-cc $options $source -o $out/linux/$name.wasm -Wl,--strip-all
  clang $options -static $source -o $out/linux/$name
done
if [ -d programs/rust ]; then
  RUSTFLAGS="-Clink-arg=--import-memory -Clink-arg=-zstack-size=65536" \
  cargo build --release --quiet --manifest-path programs/rust/Cargo.toml --target wasm32-unknown-unknown
  cp $out/target/wasm32-unknown-unknown/release/rust-*.wasm $out/programs/
fi
(cd $out/programs && printf '["%s"]' "$(ls *.wasm | sed 's/\.wasm$//' | paste -sd, | sed 's/,/","/g')") > $out/programs.json
