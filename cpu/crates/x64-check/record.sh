#!/bin/sh
# Records what QEMU does with x86-64 instructions, in the project's virtual machine. There is no
# x86-64 CPU here. See README.md for what else judges our CPU.
#   record.sh [CLASS...]             writes records/CLASS, for all classes without a name
#   record.sh explain [CLASS NUMBER]...   shows which runs of an instruction are different
set -e
cd "$(dirname "$0")"
here=$(pwd)
. ../../../tools/env.sh
target=x86_64-unknown-linux-musl
(cd ../.. && RUSTFLAGS='-C linker=rust-lld -C link-self-contained=yes' \
  cargo build -q -j3 --release -p x64-check --target $target)
program=$(cd "../../target/$target/release" && pwd)/x64-check
# This CPU has the same instructions as ours. So `tzcnt` is `bsf` with a prefix, for example.
qemu() {
  docker run --rm -i --name "cauldron-x64-check-$$" --platform linux/amd64 \
    -v "$here/records:/records" -v "$program:/program:ro" \
    -e X64_RECORDS=/records -e QEMU_CPU=Nehalem 127.0.0.1:5001/library/alpine /program "$@"
}
if [ "$1" = explain ]; then
  shift
  (cd ../.. && cargo build -q -j3 --release -p x64-check)
  qemu states "$@" | ../../target/release/x64-check explain "$@"
else
  qemu record /records "$@"
fi
