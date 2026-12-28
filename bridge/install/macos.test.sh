#!/bin/bash
# Verify the local build against its original executable without installing it.
set -euo pipefail
package=${1:?package}
original=${2:?original executable}
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
trap 'exit 1' HUP INT TERM
pkgutil --expand-full "$package" "$work/expanded"
component=$work/expanded/bridge.pkg
program=$component/Payload/cauldron-bridge

check() {
  if [ "$1" != "$2" ]; then
    printf 'Expected "%s", got "%s".\n' "$2" "$1" >&2
    exit 1
  fi
}

# Full expansion consumes AppleDouble metadata. Check both the raw archive and its payload.
xar -f "$package" --dump-toc="$work/toc.xml"
private='//ea | //user[. != "root"] | //group[. != "wheel"] | //uid[. != "0"] | //gid[. != "0"]'
check "$(xmllint --xpath "count($private)" "$work/toc.xml")" 0
check "$(pkgutil --payload-files "$package")" $'.\n./cauldron-bridge'
check "$(lsbom -s "$component/Bom")" $'.\n./cauldron-bridge'
if LC_ALL=C grep -aFq '/Users/' "$program"; then
  echo 'Local build path in cauldron-bridge.' >&2
  exit 1
fi
check "$(/usr/sbin/installer -dominfo -pkg "$package")" CurrentUserHomeDirectory
check "$(xmllint --xpath 'string(/pkg-info/@install-location)' "$component/PackageInfo")" /.local/bin
check "$(xmllint --xpath 'string(/pkg-info/@auth)' "$component/PackageInfo")" none
check "$(xmllint --xpath 'string(/pkg-info/@overwrite-permissions)' "$component/PackageInfo")" false
check "$(find "$work/expanded" -name Scripts)" ''
check "$(find "$component/Payload" -mindepth 1)" "$program"
check "$(stat -f '%Lp' "$program")" 755
cmp "$original" "$program"
lipo "$program" -verify_arch arm64 x86_64
codesign --verify --strict --all-architectures "$program"
version=$(xmllint --xpath 'string(/pkg-info/@version)' "$component/PackageInfo")
check "$("$program" --version)" "cauldron-bridge $version"
"$program" --help | grep -F 'Usage: cauldron-bridge --origin'
echo "Verified cauldron-bridge $version, $(lipo -archs "$program"), current user only."
