#!/bin/sh
# Builds the kernel into build/babayaga.wasm, with the tools of this project.
#   kernel/build-kernel.sh           optimized. Takes the result of another worktree if there is one
#   kernel/build-kernel.sh quick     for work on the kernel: a fifth of the work after a small change
#   kernel/build-kernel.sh check     only looks for errors, in a second or two
#   kernel/build-kernel.sh checks    the quick one with the feature `checks`, into build/checks.wasm
# The kernel has one variant. Every memory that it uses is shared.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
cd "$here"
. ../tools/env.sh
mode=${1:-optimized}
if [ "$mode" = optimized ] && [ "${REUSE:-}" != no ]; then
  exec node ../tools/reuse.ts "kernel${NAMES:+-names}" --from kernel/babayaga kernel/build-kernel.sh images/crates \
    --to kernel/build/babayaga.wasm kernel/build/babayaga.wat -- "$here/build-kernel.sh"
fi
out=$here/build
mkdir -p "$out"
export CARGO_TARGET_DIR="$out/target"

# Shared memory needs `core` and `alloc` built with atomics, so cargo builds its
# own. The maximum is 4 GB, and the kernel starts with 4 MB.
export RUSTFLAGS="-Ctarget-feature=+atomics,+bulk-memory,+mutable-globals \
  -Clink-arg=--import-memory -Clink-arg=--export-memory=memory \
  -Clink-arg=--shared-memory -Clink-arg=--max-memory=4294967296 \
  -Clink-arg=--initial-memory=4194304 \
  -Clink-arg=-zstack-size=65536 -Clink-arg=--demangle"
command=build name=babayaga profile=release level=-O3 options=
case $mode in
  check) command=check ;;
  quick) profile=quick level=-O1 ;;
  checks) name=checks profile=quick level=-O1 options="--features checks" CARGO_TARGET_DIR="$out/target-checks" ;;
esac
cargo $command --profile $profile $options --quiet -j3 --manifest-path babayaga/Cargo.toml \
  --target wasm32-unknown-unknown -Zbuild-std=core,alloc,compiler_builtins \
  -Zbuild-std-features=compiler-builtins-mem
[ $command = build ] || exit 0
kernel=$CARGO_TARGET_DIR/wasm32-unknown-unknown/$profile/babayaga.wasm

# Merge in what Rust cannot express: access to the program's memory and to the
# shared one. See program-memory.wat. NAMES=1 keeps the names of functions, for
# stack traces.
features="--enable-threads --enable-bulk-memory --enable-multimemory --enable-mutable-globals \
  --enable-simd --enable-sign-ext --enable-nontrapping-float-to-int --enable-reference-types --enable-multivalue"
loads=$(awk 'BEGIN { for (i = 0; i < 1024; i++) printf "(v128.load $kernel offset=%d (local.get $thread)) ", i * 16 }')
xors=$(awk 'BEGIN { for (i = 1; i < 1024; i++) printf "v128.xor " }')
work=$(mktemp -d "$out/merge.XXXXXX")
trap 'rm -rf "$work"' EXIT
sed "s/MANY_LOADS/$loads/; s/MANY_XORS/$xors/" babayaga/src/program-memory.wat > "$work/memory.wat"
wasm-as $features "$work/memory.wat" -o "$work/memory.wasm"
wasm-merge $features ${NAMES:+-g} "$kernel" kernel "$work/memory.wasm" program-memory -o "$work/merged.wasm"
wasm-opt $features $level ${NAMES:+-g} "$work/merged.wasm" -o "$work/$name.wasm"
# Large tables take no room in the file if they are all zeros at first.
data=$(wasm-objdump -h "$work/$name.wasm" | sed -n 's/^ *Data .*(size=\(0x[0-9a-f]*\)).*/\1/p')
if [ $((data)) -gt 500000 ]; then
  echo "The kernel has $((data)) bytes of data. One of its large tables does not begin with zeros only." >&2
  exit 1
fi
wasm-dis $features "$work/$name.wasm" -o "$out/$name.wat" # For test/run.mjs.
mv "$work/$name.wasm" "$out/$name.wasm"
