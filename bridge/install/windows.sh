#!/bin/bash
# From the repository root: bash bridge/install/windows.sh OUTPUT_DIR
set -euo pipefail

if [[ $# != 1 || -z $1 ]]; then
  echo 'Usage: bash bridge/install/windows.sh OUTPUT_DIR' >&2
  exit 2
fi
. tools/env.sh

mkdir -p -- "$1"
output=$(cd -- "$1" && pwd -P)
name=cauldron-bridge-windows-x64.exe
if [[ -d "$output/$name" ]]; then
  echo "$output/$name is a directory." >&2
  exit 1
fi
work=$(mktemp -d "$output/.windows.XXXXXXXX")
trap 'rm -rf "$work"' EXIT
trap 'exit 1' HUP INT TERM

# Use the project VM without reading the personal Docker configuration.
if [[ $(uname -s) == Darwin ]]; then
  unset DOCKER_CONTEXT
  export DOCKER_HOST="unix://$HOME/.colima/cauldron/docker.sock" DOCKER_CONFIG="$work/docker"
  mkdir "$DOCKER_CONFIG"
fi

# Docker refuses more CPUs than there are.
cpus=$(docker info --format '{{.NCPU}}')
((cpus < 3)) || cpus=3
# Keep the cross-compiler and NSIS in a disposable build container.
docker run --rm --name "cauldron-bridge-windows-$$" --cpus="$cpus" --memory=2200m \
  --volume "$PWD/bridge:/src:ro" --volume "$work:/out" --workdir /src --env "OUTPUT=/out/$name" \
  "${CAULDRON_MIRROR:-docker.io}/library/rust:1-slim-trixie" bash -ec '
    apt-get -qq update
    apt-get -q install -y --no-install-recommends gcc-mingw-w64-x86-64-win32 nsis
    # Older linkers emit invalid relocations for Rust thread-local storage.
    linker=$(x86_64-w64-mingw32-ld --version)
    echo "$linker"
    version=$(head -n1 <<< "$linker")
    dpkg --compare-versions "${version##* }" ge 2.44 || {
      echo "Windows builds require GNU ld 2.44 or newer." >&2
      exit 1
    }
    target=x86_64-pc-windows-gnu
    rustup target add "$target"
    cargo build --locked --release --target "$target" --target-dir /target -j3 --package cauldron-bridge
    cp "/target/$target/release/cauldron-bridge.exe" /out/
    makensis -WX -DBRIDGE=/out/cauldron-bridge.exe -DOUTPUT="$OUTPUT" install/windows.nsi
  '
node bridge/install/windows/check.mjs "$work/$name" "$work/cauldron-bridge.exe"
mv -f "$work/$name" "$output/$name"
