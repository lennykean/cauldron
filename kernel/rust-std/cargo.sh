#!/bin/sh
# cargo for wosix. Takes the arguments of cargo:
#   kernel/rust-std/cargo.sh build --manifest-path PACKAGE/Cargo.toml
#   kernel/rust-std/cargo.sh test --manifest-path PACKAGE/Cargo.toml
# `run` and `test` start the program in a container of our kernel, in Node. For a small
# program that is ready to use there is build.sh.
set -eu
folder=$PWD
here=$(cd "$(dirname "$0")" && pwd)
cd "$here"
. ../../tools/env.sh
sysroot=$(./sysroot.sh)
cd "$folder"
export RUSTC="$sysroot/bin/rustc" RUSTDOC="$sysroot/bin/rustdoc"
export CARGO_BUILD_TARGET=wasm32-wosix-linux-musl
export CARGO_TARGET_WASM32_WOSIX_LINUX_MUSL_RUNNER="node --max-old-space-size=1000 -- $here/run.mjs" WOSIX_SYSROOT="$sysroot"
# For packages with C code. The crate `cc` insists on the last one, but our compiler knows
# where its headers are.
export CC_wasm32_wosix_linux_musl="$sysroot/bin/cc" AR_wasm32_wosix_linux_musl=llvm-ar
export WASM_MUSL_SYSROOT="$sysroot"
exec cargo "$@"
