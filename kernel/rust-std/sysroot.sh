#!/bin/sh
# Prints the folder with Rust for wosix: a rustc that finds our standard library. If it is
# not there, this builds it first, in about a minute.
#   $(kernel/rust-std/sysroot.sh)/bin/rustc --target wasm32-wosix-linux-musl hello.rs
# All worktrees share the result, in .cache/rust-std. A change to the patches, the C library
# or Rust makes a new folder. The shared toolchain stays as it is.
set -eu
cd "$(dirname "$0")"
here=$PWD
. ../../tools/env.sh
target=wasm32-wosix-linux-musl
rustc=$(rustup which rustc)
c_library=$(../libc/sysroot.sh)
key=$({ shasum -a 256 sysroot.sh rustc rustdoc linker cc init.rs $target.json patches/*.patch; basename "$c_library"; "$rustc" -vV; } | shasum -a 256 | cut -c 1-16)
sysroot=$CAULDRON_MAIN/.cache/rust-std/$key
if [ -d "$sysroot" ]; then
  echo "$sysroot"
  exit
fi

echo "Building the standard library of Rust for wosix" >&2
work=$sysroot.$$
trap 'rm -rf "$work"' EXIT
theirs=$(dirname "$rustc")/../lib/rustlib
ours=$work/lib/rustlib
mkdir -p "$work/bin" "$ours/src/rust" "$ours/$target/lib/self-contained"
cp rustc rustdoc linker cc "$work/bin/"
echo "$rustc" > "$work/rustc-path"
echo "$c_library" > "$work/c-library-path"
sed "s#SYSROOT#$sysroot#" $target.json > "$ours/$target/target.json"
cp "$c_library/lib/crt1.o" "$c_library/lib/libc.a" "$ours/$target/lib/self-contained/"
# Build scripts and macros run on this PC, with its standard library.
host=$("$rustc" -vV | sed -n 's/^host: //p')
ln -s "$(cd "$theirs/$host" && pwd)" "$ours/$host"

# The sources stay in the result: `cargo -Zbuild-std` takes them from there.
library=$ours/src/rust/library
cp -Rc "$theirs/src/rust/library" "$library" 2> /dev/null || cp -R "$theirs/src/rust/library" "$library"
for patch in patches/*.patch; do
  patch --quiet --strip=0 --fuzz=0 --directory="$library" < "$patch" >&2
done
# Cargo refuses vendored files that have changed, unless there is nothing to compare them with.
for sums in "$library"/vendor/libc-0.2.*/.cargo-checksum.json; do
  package=$(sed -n 's/.*"package":"\([0-9a-f]*\)".*/\1/p' "$sums")
  echo "{\"files\":{},\"package\":\"$package\"}" > "$sums"
done

# Everything is made to be small. Programs that want it otherwise can use -Zbuild-std.
# The paths are those of a released standard library, for the messages of panics.
commit=$("$rustc" -vV | sed -n 's/^commit-hash: //p')
cd "$library"
if ! env -u CARGO_ENCODED_RUSTFLAGS -u CARGO_BUILD_TARGET -u RUSTC_WRAPPER \
  RUSTC="$work/bin/rustc" CARGO_TARGET_DIR="$work/target" \
  RUSTFLAGS="-Cembed-bitcode=yes -Zforce-unstable-if-unmarked --remap-path-prefix=$ours/src/rust=/rustc/$commit" \
  CARGO_PROFILE_RELEASE_PANIC=abort CARGO_PROFILE_RELEASE_OPT_LEVEL=s \
  nice -n 10 cargo build --release -j3 --offline --manifest-path sysroot/Cargo.toml --target $target \
  --no-default-features --features optimize_for_size --message-format=json-render-diagnostics \
  --config 'source.crates-io.replace-with="vendored-sources"' \
  --config "source.vendored-sources.directory=\"$library/vendor\"" > "$work/messages" 2> "$work/log"
then
  grep -A 12 '^error' "$work/log" >&2
  exit 1
fi
find "$work/target/$target/release/build" -name '*.rlib' -exec cp {} "$ours/$target/lib/" \;
rm -rf "$work/target" "$work/messages" "$work/log"
cd "$here"
"$work/bin/rustc" --target $target -Clinker="$work/bin/linker" --edition=2024 -Copt-level=s -Cstrip=symbols init.rs -o "$work/bin/init.wasm"
cd /
# Somebody else may have been faster.
[ -d "$sysroot" ] || mv "$work" "$sysroot"
echo "$sysroot"
