# Puts the project's own tools first in PATH. Nothing is installed outside of .cache.
#   . tools/env.sh
# Works from every worktree: the tools live in the main one.
CAULDRON_MAIN=$(cd "$(git rev-parse --path-format=absolute --git-common-dir)/.." && pwd)
export CAULDRON_MAIN
export RUSTUP_HOME="$CAULDRON_MAIN/.cache/rustup" CARGO_HOME="$CAULDRON_MAIN/.cache/cargo"
# Pick one Rust toolchain even if the cache has more than one host or target.
rust_arch=$(uname -m)
[ "$rust_arch" != arm64 ] || rust_arch=aarch64
CHROME=${CAULDRON_CHROME:-}
case $(uname -s) in
  Darwin)
    rust_host=$rust_arch-apple-darwin
    PATH="/opt/homebrew/opt/llvm/bin:$PATH"
    # Only this VM has the project's mirror. Never use the person's default Docker.
    export DOCKER_CONTEXT=colima-cauldron CAULDRON_MIRROR=127.0.0.1:5001
    chrome_cache=$HOME/Library/Caches/ms-playwright
    if [ -z "$CHROME" ] && [ -d "$chrome_cache" ]; then
      case $rust_arch in aarch64) chrome_platform=mac-arm64 ;; *) chrome_platform=mac-x64 ;; esac
      CHROME=$(find "$chrome_cache" -maxdepth 6 -path "*/chromium-*/chrome-$chrome_platform/*.app/Contents/MacOS/*" | sort -V | tail -1)
    fi
    ;;
  *)
    rust_host=$rust_arch-unknown-linux-gnu
    export DOCKER_CONTEXT=cauldron
    # The cache of tools/chrome.ts. Sourcing this file must never start a download.
    chrome_cache=$CAULDRON_MAIN/.cache/chrome/chrome
    if [ -z "$CHROME" ] && [ -d "$chrome_cache" ]; then
      case $rust_arch in aarch64) chrome_platform=linux_arm ;; *) chrome_platform=linux ;; esac
      CHROME=$(find "$chrome_cache" -maxdepth 3 -path "*/$chrome_platform-*/chrome-linux*/chrome" | sort -V | tail -1)
    fi
    ;;
esac
export CHROME
rust_dir="$RUSTUP_HOME/toolchains/1.100.1-$rust_host"
# wasm-ld for clang comes with Rust. setup.ts supplies clang if the PC has none.
wasm_ld="$rust_dir/lib/rustlib/$rust_host/bin/gcc-ld"
export PATH="$CAULDRON_MAIN/.cache/tools/clang/bin:$CARGO_HOME/bin:$rust_dir/bin:$CAULDRON_MAIN/.cache/tools/binaryen/bin:$CAULDRON_MAIN/.cache/tools/wabt/bin:$CAULDRON_MAIN/.cache/tools/wasm-bindgen/bin:$wasm_ld:$PATH"
# Shared wasm memory needs a standard library that is built with atomics.
export RUSTC_BOOTSTRAP=1
# Node keeps our TypeScript without its types here. Otherwise it spends 0.1 s on that each time.
export NODE_COMPILE_CACHE="$CAULDRON_MAIN/.cache/node-compiled"
# Translated code of images, for the machines of all worktrees. See docs/machine.md.
export CAULDRON_PACKS="$CAULDRON_MAIN/.cache/packs"
