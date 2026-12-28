#!/bin/bash
# Builds everything that the page needs, the page, and the extension: about 20 minutes the first time,
# and a minute later, because each part only repeats what has changed. Then "npm run dev" in editor/
# serves the page, and extension/README.md says how to load the extension.
cd "$(dirname "$0")/.." || exit 1
set -e
if [[ ${CAULDRON_BRIDGE_INSTALLERS+x} ]]; then node tools/stage-bridge.mjs; fi
node tools/setup.ts
. tools/env.sh

# part FOLDER COMMAND: installs the folder's packages if they are missing or outdated, and runs the command.
part() {
  echo "== $1: ${2:-packages}"
  (cd "$1" && { [ node_modules/.package-lock.json -nt package-lock.json ] || npm ci --no-audit --no-fund --silent; } && eval "$2")
}

echo '== kernel'
kernel/build-kernel.sh
echo '== cpu: the emulator'
node cpu/build.mjs
echo '== bridge: the program, and its end in the browser'
node bridge/build.mjs native
bridge/client/build.sh
part images 'node scripts/build.ts wasm'
echo '== cli: the terminal, and the tools of dev environments'
node cli/tools/build.ts
node cli/terminal/build.ts
part machine
part core 'node scripts/build.ts web'
part desktop
part extension
part node 'npm run -s build'
part editor 'npm run -s setup && npm run -s build && npm run -s build:page'
part extension 'npm run -s build'
node tools/package-extension.ts
