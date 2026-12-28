#!/bin/bash
# From the repository root: bash bridge/install/linux.sh OUTPUT_DIR
set -e
. tools/env.sh
set -u
if [[ $# != 1 || -z $1 ]]; then
  echo 'Usage: bash bridge/install/linux.sh OUTPUT_DIR' >&2
  exit 2
fi

mkdir -p -- "$1"
out=$(cd -- "$1" && pwd)
work=$(mktemp -d "$out/.bridge-linux.XXXXXX")
trap 'rm -rf "$work"' EXIT
trap 'exit 1' HUP INT TERM

# Use Rust's bundled linker and musl for both CPUs, including on macOS.
export CARGO_TARGET_AARCH64_UNKNOWN_LINUX_MUSL_LINKER=rust-lld
export CARGO_TARGET_X86_64_UNKNOWN_LINUX_MUSL_LINKER=rust-lld
# Panic messages can include local paths, even for Rust's standard library.
CARGO_ENCODED_RUSTFLAGS="--remap-path-prefix=$PWD=/cauldron"
CARGO_ENCODED_RUSTFLAGS+=$'\x1f'"--remap-path-prefix=$CARGO_HOME=/cargo"
CARGO_ENCODED_RUSTFLAGS+=$'\x1f'"--remap-path-prefix=$work=/build"
CARGO_ENCODED_RUSTFLAGS+=$'\x1f'"--remap-path-prefix=$(rustc --print sysroot)=/rust"
export CARGO_ENCODED_RUSTFLAGS
cargo build --release --locked -j3 --manifest-path bridge/Cargo.toml --bin cauldron-bridge \
  --target-dir "$work" --target x86_64-unknown-linux-musl --target aarch64-unknown-linux-musl
node bridge/install/linux/package.ts "$work" "$out"
