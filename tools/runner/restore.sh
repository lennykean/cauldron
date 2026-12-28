#!/bin/bash
# From a runner checkout. Use build in a full build job, then page, extension or
# stand-ins from a fresh checkout in each small job. Add bridge for the native program.
# check restores all seven inputs. Only exit 3 means a build can fill a missing entry.
# For an older checkout, pass this file's contents as the argument of bash -c.
set -euo pipefail
die() { echo "restore: $*" >&2; exit 1; }

mode=${1:-} native=${2:-}
case "$mode:$native:$#" in
  build::1|keys::1|page::1|extension::1|stand-ins::1|page:bridge:2|extension:bridge:2) ;;
  check::1) native=bridge ;;
  *) die 'use build, check, keys, page [bridge], extension [bridge] or stand-ins' ;;
esac

# The two CLI layers and bridge client are normally assembled anew in each
# checkout. When PARTS in cli/tools/build.ts takes a program from another
# folder, include its sources here too.
inputs=(cli debugger bridge core/Cargo.toml core/Cargo.lock core/crates/api core/crates/dockerfile
  kernel/busybox kernel/libc kernel/wosix kernel/rust-std kernel/toolchain
  tools/env.sh tools/setup.ts tools/cache.ts tools/reuse.ts tools/runner/install.sh)
layers=(cli/tools/dist/tools.{json,tar} cli/terminal/dist/terminal.{json,tar} bridge/client/build/bridge-client.wasm)
stage=.work/runner-machine
machine=(runner-machine-v1 --from "${inputs[@]}" --to "$stage")

# Keep the order of --to identical to the corresponding build scripts. reuse.ts
# also includes tools/env.sh, the platform and the architecture.
key() {
  if [[ $mode = keys ]]; then
    echo "$*"
  elif [[ $mode = check ]]; then
    # Only a miss may schedule a build. File errors and a broken checkout must remain errors.
    git ls-files -z --cached --others --exclude-standard -- tools/env.sh "${@:3}" >/dev/null
    node tools/reuse.ts "$@" -- sh -c 'exit 3' || {
      [[ $? = 3 ]] || die "cannot read the $1 cache"
      echo "Cold $1. Run a full build first." >&2
      exit 3
    }
  else
    node tools/reuse.ts "$@" -- false || die "cannot restore $1 for this checkout. Run a full build first."
  fi
}

restore() {
  key engine-web --from core/crates core/scripts core/Cargo.toml core/Cargo.lock --to core/dist/web core/dist/stand-ins
  key node --from node/build.ts node/data node/native node/package-lock.json node/patches.ts node/source.sh node/src kernel/libc kernel/wosix/wosix.h --to node/dist
  if [[ $mode != stand-ins ]]; then
    key kernel --from kernel/babayaga kernel/build-kernel.sh images/crates --to kernel/build/babayaga.wasm kernel/build/babayaga.wat
    key emulator --from cpu/crates cpu/Cargo.toml cpu/Cargo.lock cpu/build.mjs cpu/link.sh cpu/shared-memory.mjs \
      --to cpu/dist/{emulator-96m,emulator,emulator-1g,emulator-3g,translator}.wasm
    key images --from images/crates images/scripts images/.cargo images/Cargo.toml images/Cargo.lock --to images/dist/images.wasm
    key "${machine[@]}"
  fi
  if [[ $native = bridge || $mode = keys ]]; then
    key bridge-linux --from bridge/{src,client/src,client/Cargo.toml,testclient,Cargo.toml,Cargo.lock,build.mjs} --to bridge/dist/linux/cauldron-bridge
  fi
}

if [[ $mode = keys ]]; then restore; exit 0; fi

[[ $(uname -s) = Linux && $(uname -m) = x86_64 ]] || die 'requires an x86-64 Linux runner'
. tools/env.sh
mkdir -p .work
[[ ! -e "$stage" && ! -e "$stage.fresh" ]] || die 'use a fresh runner checkout'
for name in REUSE BUSYBOX NAMES OPT_LEVEL RUSTFLAGS CARGO_ENCODED_RUSTFLAGS RUSTC RUSTC_WRAPPER RUSTC_WORKSPACE_WRAPPER \
            CARGO_BUILD_TARGET CARGO_TARGET_DIR CC CXX CFLAGS CXXFLAGS LDFLAGS "${!CARGO_PROFILE_@}" "${!CARGO_TARGET_@}"; do
  [[ -z "${!name:-}" ]] || die "cannot use the normal runner build with $name set"
done

need() {
  local file
  for file in "$@"; do
    [[ -f "$file" && -s "$file" && ! -L "$file" ]] || die "missing or empty $file"
  done
}

# On a hit reuse.ts replaces its destination. Keep the outputs of the fresh
# build intact, then prove that a second job can really restore the same bytes.
if [[ $mode = build ]]; then
  # A snapshot can predate the shared source lock, even with the current launcher.
  [[ -s editor/scripts/source.mjs ]] && grep -Fq 'await reserveSource()' editor/scripts/setup.mjs &&
    grep -Fq "from './source.mjs'" editor/scripts/build.mjs ||
    die 'build requires the editor source lock from dd463282c. Update the snapshot before setup.'
  before=$(git rev-parse HEAD)
  changes=$(git status --porcelain --untracked-files=all --ignored -- "${inputs[@]}")
  [[ -z $changes ]] || die 'build needs a clean checkout without previous outputs'
  tools/build.sh
  changes=$(git status --porcelain --untracked-files=all -- "${inputs[@]}")
  [[ -z $changes && $(git rev-parse HEAD) = "$before" ]] || die 'runner inputs changed during the build'
  need "${layers[@]}"
  mkdir "$stage"
  cp "${layers[@]}" "$stage/"
  node tools/reuse.ts "${machine[@]}" -- true
  mv "$stage" "$stage.fresh"
  key "${machine[@]}"
  for file in "${layers[@]}"; do cmp "$file" "$stage/${file##*/}"; done
  echo 'Verified the five runner-machine-v1 files'
  exit 0
fi

export npm_config_offline=true CARGO_NET_OFFLINE=true GOPROXY=off PUPPETEER_SKIP_DOWNLOAD=true
cache=$CAULDRON_MAIN/.cache

# The editor and extension packs are shared. A builder may replace them
# while npm prepares this checkout. Verify what the assembler actually linked.
editor() {
node --input-type=module - "$mode" <<'CHECK'
import { spawnSync } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { constants } from 'node:os';
import { join } from 'node:path';
import { hashOfChanges } from './editor/scripts/patch.mjs';
import { buildsDir, desktopExtensionsDir, editorDir, vscodeDir } from './editor/scripts/paths.mjs';
const mode = process.argv[2];
const build = join(buildsDir, hashOfChanges());
const at = (name) => statSync(name, { throwIfNoEntry: false });
const publication = at('editor/scripts/published.mjs') && await import('./editor/scripts/published.mjs');

function verify(web, packs) {
  const stamp = join(packs, 'built-by.ts');
  if (!at(web)) return { missing: web };
  if (!at(stamp)) return { missing: stamp };
  for (const folder of [join(web, 'extensions'), join(web, 'node_modules')]) {
    if (!at(folder)?.isDirectory()) throw new Error(`Missing editor folder ${folder}. Run a full build first.`);
  }
  if (!readFileSync(stamp).equals(readFileSync('extension/extension-packs/build.ts'))) throw new Error(`Wrong extension stamp in ${stamp}`);
  const index = readFileSync(join(packs, 'index.json'));
  const { version } = JSON.parse(index);
  if (!/^[0-9a-f]{16}$/.test(version)) throw new Error('No editor extension pack version');
  const archive = version + '.zip';
  for (const file of [join(web, 'out/vs/cauldron/extension-host.js'), join(web, 'out/vs/code/browser/chromeExtension/workbench.js'),
                      join(packs, archive), join(vscodeDir, 'extensions/node_modules/typescript/lib/typescript.js')]) {
    const info = at(file);
    if (!info?.isFile() || !info.size) throw new Error(`Missing editor file ${file}. Run a full build first.`);
  }
  return { index, archive, bytes: mode === 'check' ? undefined : readFileSync(join(packs, archive)) };
}

function read() {
  if (!publication) return verify(build, desktopExtensionsDir);
  const result = publication.readPublished(build, verify);
  if (result) return result;
  // The reader saw an absent directory. It may already be back. A build
  // should only be scheduled if we can name a missing input.
  for (const dir of [build, desktopExtensionsDir]) if (!at(dir)) return { missing: dir };
  throw new Error(`Cannot verify the editor publication for ${build}. Both directories are now present.`);
}

function run(command, args, cwd) {
  const { error, status, signal } = spawnSync(command, args, { cwd, stdio: 'inherit' });
  if (error) throw error;
  if (signal) console.error(`${command} ended by ${signal}`);
  process.exitCode = status ?? 128 + constants.signals[signal];
  return status === 0;
}

function prepare() {
  const before = read();
  if (before.missing) {
    console.error(`Cold ${before.missing}. Run a full build first.`);
    process.exitCode = mode === 'check' ? 3 : 1;
    return;
  }
  if (mode === 'check') {
    console.log('Found editor build', build);
    return;
  }
  console.log('Assembling from', build);
  for (const part of ['machine', 'editor', 'desktop', 'extension']) {
    if (!run('npm', ['ci', '--offline', '--ignore-scripts', '--no-audit', '--no-fund'], part)) return;
  }
  if (!run('node', ['editor/scripts/assemble.mjs'])) return;
  const after = read();
  if (after.missing) throw new Error(`Lost ${after.missing} during editor assembly`);
  const linked = join(editorDir, 'vscode/vscode-extensions');
  if (!before.index.equals(after.index) || !before.bytes.equals(after.bytes) ||
      !before.index.equals(readFileSync(join(linked, 'index.json'))) ||
      !before.bytes.equals(readFileSync(join(linked, before.archive)))) {
    throw new Error('Desktop extension packs changed during assembly');
  }
}
// Keep the cache entry through the installs as well as the individual reads.
// Older snapshots lack pins. They still need both checks.
const release = mode !== 'check' && publication?.pinBuild?.(build);
try { prepare(); } finally { if (release) release(); }
CHECK
}
if [[ $mode = check ]]; then editor; fi

# These bundled extensions would otherwise download their programs or compile Go.
# Refuse a different version until its cache paths have been checked too.
pinned() {
  grep -Fq "$2" "$1" || die "check the warm inputs for $1. Expected $2"
}
pinned debugger/build.ts debugpy-1.8.23-py2.py3-none-any.whl
pinned extension/js-debug/build.ts "const version = '1.151.0'"
pinned extension/debugging/linux-programs.ts "version: 'go1.27.5'"
pinned extension/languages/servers.ts "once('ty-1.5.0'"
pinned extension/languages/servers.ts "name: 'gopls', module: 'golang.org/x/tools/gopls', version: 'v0.25.0'"
pinned extension/languages/servers.ts "name: 'dlv', module: 'github.com/go-delve/delve', folder: '/cmd/dlv', version: 'v1.28.0'"
need "$cache/debug/downloads"/{debugpy-1.8.23-py2.py3-none-any.whl,ms-vscode.js-debug.1.151.0.vsix} \
     "$cache/languages/servers"/{ty-1.5.0/ty,gopls-v0.25.0-go1.27.5/gopls,dlv-v1.28.0-go1.27.5/dlv}.gz

restore
need core/dist/web/wci_core_web{.js,_bg.wasm} core/dist/stand-ins/wci_stand_ins_web{.js,_bg.wasm} node/dist/node-24.{js,LICENSE.txt}
if [[ $native = bridge ]]; then
  need bridge/dist/linux/cauldron-bridge
  [[ -x bridge/dist/linux/cauldron-bridge ]] || die 'the native bridge is not executable'
fi
machineFiles=(kernel/build/babayaga.wasm cpu/dist/{emulator-96m,emulator,emulator-1g,emulator-3g,translator}.wasm images/dist/images.wasm "${layers[@]}")
if [[ $mode != stand-ins ]]; then
  for file in "${layers[@]}"; do
    need "$stage/${file##*/}"
    mkdir -p "${file%/*}"
    cp "$stage/${file##*/}" "$file"
  done
  need "${machineFiles[@]}"
fi
if [[ $mode = check ]]; then echo 'All runner inputs restored'; exit 0; fi

editor
if [[ $mode = extension ]]; then
  (cd extension && npm run -s build)
  out=extension/dist/chrome-mv3
  need "$out"/{manifest.json,editor.html,everything.html,sidepanel.html,offscreen.html}
else
  if [[ $mode = stand-ins ]]; then node editor/web/build.ts --stand-ins
  else node editor/web/build.ts
  fi
  out=editor/dist/web
  need "$out/index.html"
fi
for folder in editor/dist/editor "$out/editor"; do
  need "$folder"/open-editor.js "$folder"/vscode/out/vs/cauldron/{node-24,extension-host}.js
done
if [[ $mode != stand-ins ]]; then
  for file in "${machineFiles[@]}"; do cmp "$file" "$out/machine/${file##*/}"; done
fi
echo "Ready for $mode tests in $out"
