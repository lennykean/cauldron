#!/bin/bash
# Checks that the patches still apply to the pinned Blink source, one by one.
set -e
here=$(cd "$(dirname "$0")/.." && pwd)
tmp=$(mktemp -d)
tar -xzf "$here/third_party/blink-src.tar.gz" -C "$tmp" --strip-components=1
for p in "$here"/patches/*.patch; do patch -s -d "$tmp" -p1 <"$p"; done
echo "$(ls "$here"/patches/*.patch | wc -l) patches apply"
[ -z "$1" ] || diff -r "$tmp/blink" "$1/blink" && echo "and give the same source as $1"
rm -rf "${tmp:?}"
