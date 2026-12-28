#!/bin/sh
# Builds the benchmark programs, Blink's own tests and Blink as a normal Linux
# program. Runs in the cauldron-cpu-cc container. Everything here is ordinary
# x86-64 Linux code, the browser needs no special version.
set -e
out=/work/bench/bin
mkdir -p $out/tests
cd /work/bench
gcc -O2 -static -o $out/compute compute.c -lm
gcc -O2 -static -o $out/spawn spawn.c
gcc -O1 -static -o $out/fault fault.c
strip $out/compute $out/spawn $out/fault

sh /work/scripts/build-native.sh

cd /build/native
for s in test/asm/*.S; do
  n=$(basename $s .S)
  gcc -c -I. -Itest/asm -o /tmp/t.o $s
  ld -static --omagic -z noexecstack -z max-page-size=65536 -z common-page-size=65536 /tmp/t.o -o $out/tests/asm-$n
done
for s in test/func/*.c; do
  n=$(basename $s .c)
  gcc -O -g -w -isystem. -iquote. -static -no-pie -Wl,-z,max-page-size=65536 -Wl,-z,common-page-size=65536 $s -o $out/tests/func-$n
done
echo "$(ls $out/tests | wc -l) tests built"
