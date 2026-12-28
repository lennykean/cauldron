#!/bin/sh
set -eu

fail() {
    printf '%s\n' "$1" >&2
    exit 1
}

case "$(uname -s):$(uname -m)" in
    Linux:x86_64|Linux:amd64) arch=x64 ;;
    Linux:aarch64|Linux:arm64) arch=arm64 ;;
    *) fail 'Linux x64 or arm64 required.' ;;
esac
[ "$arch" = '@ARCH@' ] || fail "Download the Linux $arch package."
case ${HOME:-} in
    /*) [ -d "$HOME" ] || fail 'Home directory missing.' ;;
    *) fail 'HOME must be an absolute path.' ;;
esac

source=$(dirname "$0")/cauldron-bridge
[ -f "$source" ] || fail 'Missing cauldron-bridge beside install.sh.'
bin=$HOME/.local/bin
target=$bin/cauldron-bridge
for path in "$HOME/.local" "$bin" "$target"; do
    [ ! -L "$path" ] || fail "Symbolic link at $path."
done
action=Install
if [ -e "$target" ]; then
    [ -f "$target" ] || fail "Expected a regular file at $target."
    action=Replace
fi
printf '%s ~/.local/bin/cauldron-bridge [y/N] ' "$action"
IFS= read -r reply || fail 'Canceled'
case $reply in
    y|Y|[Yy][Ee][Ss]) ;;
    *) fail 'Canceled' ;;
esac

# Verify the staged file before replacing an existing or running bridge.
mkdir -p "$bin"
stage=$(mktemp "$bin/.cauldron-bridge.XXXXXX")
trap 'rm -f "$stage"' EXIT
trap 'exit 1' HUP INT TERM
cat < "$source" > "$stage"
digest=$(sha256sum < "$stage")
[ "${digest%% *}" = '@SHA256@' ] || fail 'Bridge checksum mismatch.'
chmod 755 "$stage"
mv -fT "$stage" "$target"
printf 'Installed\n'
