#!/bin/sh
# Compiles the guest programs again. Only needed after a change to programs.c. They are the same
# as for arm64, so that the speed of both can be compared.
set -eu
cd "$(dirname "$0")"
. ../../../../../tools/env.sh
clang --target=x86_64-linux-gnu -march=x86-64 -O2 -fno-vectorize -fno-slp-vectorize \
  -fno-unroll-loops -fno-stack-protector -ffreestanding -fno-asynchronous-unwind-tables \
  -c ../../../arm64/examples/speed/programs.c -o programs.o
llvm-objcopy -O binary --only-section=.text programs.o programs.bin
rm programs.o
