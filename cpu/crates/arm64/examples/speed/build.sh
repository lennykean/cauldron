#!/bin/sh
# Compiles the guest programs again. Only needed after a change to programs.c.
set -eu
cd "$(dirname "$0")"
. ../../../../../tools/env.sh
clang --target=aarch64-linux-gnu -march=armv8-a -O2 -fno-vectorize -fno-slp-vectorize \
  -fno-unroll-loops -fno-math-errno -fno-stack-protector -ffreestanding -fno-asynchronous-unwind-tables \
  -c programs.c -o programs.o
llvm-objcopy -O binary --only-section=.text programs.o programs.bin
rm programs.o
