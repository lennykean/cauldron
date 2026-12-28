#!/bin/sh
# Builds Blink as a normal Linux program, for comparison. It uses the same
# source and patches as the browser version. Runs in the cauldron-cpu-cc container.
set -e
src=/build/native
rm -rf $src && mkdir -p $src
tar -xzf /work/third_party/blink-src.tar.gz -C $src --strip-components=1
for p in /work/patches/*.patch; do patch -s -d $src -p1 <"$p"; done
cd $src
MODE=rel ./configure --static >configure.txt 2>&1
make -j4 MODE=rel o/rel/blink/blink >make.txt 2>&1 || { tail -20 make.txt; exit 1; }
strip -o /work/bench/bin/blink o/rel/blink/blink
ls -la /work/bench/bin/blink
