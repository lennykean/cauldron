#!/bin/sh
# On Linux, after the build: sh bridge/install/linux/test.sh OUTPUT_DIR
set -eu
case $(uname -m) in
    x86_64) arch=x64 other=arm64 ;;
    aarch64) arch=arm64 other=x64 ;;
    *) printf 'Unsupported architecture\n' >&2; exit 1 ;;
esac
packages=$(cd "$1" && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
export HOME="$work/test home"
bin="$HOME/.local/bin"
target="$bin/cauldron-bridge"
mkdir "$HOME"
printf 'unchanged\n' > "$HOME/.profile"

cd "$work"
tar xzf "$packages/cauldron-bridge-linux-$arch.tar.gz"
tar xzf "$packages/cauldron-bridge-linux-$other.tar.gz"
cd "cauldron-bridge-linux-$arch"
test -x ./install.sh
test -x ./cauldron-bridge

reject() {
    if printf '%s\n' "$1" | "$2"; then
        printf 'Unexpected success for %s\n' "$2" >&2
        exit 1
    fi
}

reject y "../cauldron-bridge-linux-$other/install.sh"
reject n ./install.sh
reject '' ./install.sh
test ! -e "$HOME/.local"
printf 'y\n' | ./install.sh
cmp cauldron-bridge "$target"
"$target" --version
"$target" --help | grep 'Usage: cauldron-bridge --origin'

# Preserve an old inode during replacement, as for a running bridge.
printf 'old\n' > "$target"
ln "$target" "$work/old"
reject n ./install.sh
test "$(cat "$target")" = old
mv cauldron-bridge saved
reject y ./install.sh
printf 'incomplete\n' > cauldron-bridge
reject y ./install.sh
test "$(cat "$target")" = old
test "$(ls -A "$bin")" = cauldron-bridge
mv saved cauldron-bridge
(cd .. && printf 'Y\n' | "./cauldron-bridge-linux-$arch/install.sh")
cmp cauldron-bridge "$target"
test "$(cat "$work/old")" = old
test -x "$target"

rm "$target"
ln -s "$HOME/.profile" "$target"
reject y ./install.sh
test -L "$target"
rm "$target"
mkdir "$target"
reject y ./install.sh
test -z "$(ls -A "$target")"
test "$(cat "$HOME/.profile")" = unchanged
test "$(find "$HOME" -type f)" = "$HOME/.profile"
printf 'Passed on Linux %s\n' "$arch"
