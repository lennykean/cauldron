#!/bin/bash
# Build an unsigned Universal 2 installer on macOS with the project's Rust and rust-src.
#   bash bridge/install/macos.sh OUTPUT_DIR
set -euo pipefail
if [ "$#" -ne 1 ] || [ -z "$1" ]; then
  echo 'Usage: bash bridge/install/macos.sh OUTPUT_DIR' >&2
  exit 2
fi
if [ "$(uname -s)" != Darwin ]; then
  echo 'Building the macOS installer requires a Mac.' >&2
  exit 1
fi
. tools/env.sh

mkdir -p -- "$1"
out=$(cd -- "$1" && pwd)
package=cauldron-bridge-macos.pkg
if [ -d "$out/$package" ]; then
  echo "$out/$package is a directory." >&2
  exit 1
fi
work=$(mktemp -d "$out/.macos.XXXXXX")
trap 'rm -rf "$work"' EXIT
trap 'exit 1' HUP INT TERM

# Use rust-src for both targets so neither host needs an extra rustup target.
cargo build --manifest-path bridge/Cargo.toml --package cauldron-bridge --release --locked -j3 \
  --target-dir "$work/target" --target aarch64-apple-darwin --target x86_64-apple-darwin \
  -Zbuild-std=std,panic_unwind -Ztrim-paths --config 'profile.release.trim-paths="all"'

(
  cd "$work"
  mkdir root
  program=root/cauldron-bridge
  lipo -create target/{aarch64,x86_64}-apple-darwin/release/cauldron-bridge -output "$program"
  chmod 755 "$program"
  id=dev.cauldron.bridge
  # A local ad hoc signature covers both slices. No signing identity is used.
  codesign --force --sign - --timestamp=none --identifier "$id" "$program"
  version=$("$program" --version)
  version=${version#cauldron-bridge }

  # Installer resolves this location against the single allowed domain, the user's home.
  pkgbuild --root root --identifier "$id" --version "$version" --install-location /.local/bin component.pkg
  # pkgbuild can add AppleDouble records with build-machine attributes. Archive only
  # the directory and the program. Use the same neutral owner in the payload and BOM.
  pkgutil --expand component.pkg component
  (cd root && printf '%s\n' . ./cauldron-bridge | cpio -o -c -R 0:0 | gzip -n) > component/Payload
  lsbom component/Bom | grep -v '^[.]/[.]_' > entries
  mkbom -i entries component/Bom
  # Preserve existing directory permissions and request no administrator privileges.
  sed -i '' -e 's/auth="root"/auth="none"/' -e 's/overwrite-permissions="true"/overwrite-permissions="false"/' \
    -e 's/numberOfFiles="[0-9]*"/numberOfFiles="2"/' component/PackageInfo
  # pkgutil --flatten would include the builder's login in the archive header.
  (cd component && xar --distribution --no-compress='^Payload$' -cf ../bridge.pkg Bom PackageInfo Payload)
  cat > Distribution.xml <<XML
<?xml version="1.0" encoding="utf-8"?>
<installer-gui-script minSpecVersion="2">
    <title>Cauldron Bridge</title>
    <options customize="never" require-scripts="false" hostArchitectures="arm64,x86_64"/>
    <domains enable_anywhere="false" enable_currentUserHome="true" enable_localSystem="false"/>
    <choices-outline><line choice="$id"/></choices-outline>
    <choice id="$id" visible="false"><pkg-ref id="$id"/></choice>
    <pkg-ref id="$id" version="$version">bridge.pkg</pkg-ref>
</installer-gui-script>
XML
  productbuild --distribution Distribution.xml "$package"
)
bash bridge/install/macos.test.sh "$work/$package" "$work/root/cauldron-bridge"
mv -f "$work/$package" "$out/$package"
