#!/bin/sh
# Builds a Rust package for wosix, as small as we can make it without loss of functions:
#   kernel/rust-std/build.sh PACKAGE-FOLDER OUTPUT.wasm [CARGO-OPTION...]
# A package with several programs needs `--bin NAME`. OPT_LEVEL=3 makes programs that compute
# a lot faster and larger. NAMES=1 keeps the names of functions, for stack traces.
set -eu
[ $# -ge 2 ] || { sed -n '2,/^[^#]/s/^# //p' "$0" >&2; exit 2; }
here=$(cd "$(dirname "$0")" && pwd)
manifest=$1/Cargo.toml
output=$2
shift 2

# What matters most is that the linker sees all crates as one program.
export CARGO_PROFILE_RELEASE_LTO=fat CARGO_PROFILE_RELEASE_CODEGEN_UNITS=1
export CARGO_PROFILE_RELEASE_OPT_LEVEL="${OPT_LEVEL:-z}" CARGO_PROFILE_RELEASE_DEBUG=false
export CARGO_PROFILE_RELEASE_STRIP=$([ -n "${NAMES:-}" ] && echo debuginfo || echo symbols)
programs=$("$here/cargo.sh" build --release -j3 --manifest-path "$manifest" --message-format=json-render-diagnostics "$@" \
  | sed -n 's/.*"executable":"\([^"]*\)".*/\1/p')
case $programs in
  "") echo "The package has no program" >&2; exit 1 ;;
  *"
"*) printf 'Choose one with --bin NAME:\n%s\n' "$programs" >&2; exit 1 ;;
esac

cd "$here"
. ../../tools/env.sh
cd "$OLDPWD"
wasm-opt -Oz ${NAMES:+-g} --enable-bulk-memory --enable-mutable-globals --enable-sign-ext \
  --enable-nontrapping-float-to-int --enable-reference-types --enable-multivalue --enable-exception-handling \
  --enable-simd "$programs" -o "$output"
