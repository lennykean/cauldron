#!/usr/bin/env bash
# On macOS: bash bridge/install/build.sh OUTPUT
# For separate builds, collect the three scripts' outputs in one directory,
# then run node tools/package-bridge.mjs DIRECTORY OUTPUT.
set -euo pipefail

if [[ $# != 1 || -z $1 ]]; then
  echo 'Usage: bash bridge/install/build.sh OUTPUT' >&2
  exit 2
fi

root=$(cd "$(dirname "$0")/../.." && pwd)
# Colima shares the project, but may not share the Mac's temporary directory.
raw=$(mktemp -d "$root/.cauldron-bridge.XXXXXXXX")
trap 'rm -rf "$raw"' EXIT
(
  cd "$root"
  . tools/env.sh
  for platform in linux macos windows; do
    bash "bridge/install/$platform.sh" "$raw"
  done
)
node "$root/tools/package-bridge.mjs" "$raw" "$1"
