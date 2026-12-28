#!/bin/bash
# Try the host paths even when this PC is the only one available.
set -euo pipefail
script=$(cd "$(dirname "$0")/.." && pwd)/env.sh
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
cd "$work"
git init -q
home=$(pwd -P)
export HOME=$home
for host in aarch64-apple-darwin x86_64-unknown-linux-gnu; do
  rust=.cache/rustup/toolchains/1.100.1-$host
  mkdir -p "$rust/bin" "$rust/lib/rustlib/$host/bin/gcc-ld"
done
mkdir -p .cache/tools/clang/bin
touch .cache/tools/clang/bin/clang
chmod +x .cache/tools/clang/bin/clang

check() (
  PATH=/usr/bin:/bin
  unset CHROME CAULDRON_CHROME CAULDRON_MIRROR DOCKER_CONTEXT
  uname() { if [ "$1" = -m ]; then echo "$arch"; else echo "$system"; fi; }
  system=$1 arch=$2
  . "$script"
  rust="$home/.cache/rustup/toolchains/1.100.1-$3"
  echo "$1 $2: $PATH"
  [ -z "$CHROME" ]
  case ":$PATH:" in *":$rust/bin:"*) ;; *) exit 1 ;; esac
  case ":$PATH:" in *":$rust/lib/rustlib/$3/bin/gcc-ld:"*) ;; *) exit 1 ;; esac
  [ "$(command -v clang)" = "$home/.cache/tools/clang/bin/clang" ]
  if [ "$1" = Darwin ]; then
    [ "$DOCKER_CONTEXT" = colima-cauldron ]
    [ "$CAULDRON_MIRROR" = 127.0.0.1:5001 ]
    browser="$home/Library/Caches/ms-playwright/chromium-159/chrome-mac-arm64/Test.app/Contents/MacOS/Test"
    other=${browser/arm64/x64}
    mkdir -p "$(dirname "$other")"
    touch "$other"
  else
    case "$PATH" in */opt/homebrew*) exit 1 ;; esac
    [ "$DOCKER_CONTEXT" = cauldron ]
    [ -z "${CAULDRON_MIRROR:-}" ]
    browser="$home/.cache/chrome/chrome/linux-159/chrome-linux64/chrome"
    CAULDRON_MIRROR=mirror.example
  fi
  mkdir -p "$(dirname "$browser")"
  touch "$browser"
  . "$script"
  [ "$CHROME" = "$browser" ]
  CAULDRON_CHROME="$home/other browser"
  . "$script"
  [ "$CHROME" = "$CAULDRON_CHROME" ]
  if [ "$1" = Linux ]; then [ "$CAULDRON_MIRROR" = mirror.example ]; fi
)
check Linux x86_64 x86_64-unknown-linux-gnu
check Darwin arm64 aarch64-apple-darwin
