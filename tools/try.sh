#!/bin/bash
# Builds Cauldron, and opens it in the browser. Everything that it downloads and builds is in the
# project's folder.
#   tools/try.sh [--port PORT]
cd "$(dirname "$0")/.." || exit 1
if ! node -e 'process.exit(process.versions.node.split(".")[0] >= 25 ? 0 : 1)' 2> /dev/null; then
  echo 'This needs Node.js 25 or later: https://nodejs.org' >&2
  exit 1
fi
tools/build.sh || exit
. tools/env.sh
cd editor && exec npm run -s dev -- --no-build --open "$@"
