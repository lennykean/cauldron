#!/bin/sh
# Puts what the image needs into /image. Runs in the folder with the sources, see Dockerfile.
set -eu
to=/image/opt/ltp
mkdir -p $to/testcases
cp -r /out/opt/ltp/testcases/* $to/testcases/
cp -r runtest /own/kernel-config $to/
gcc -O2 -Wall -Wl,-z,max-page-size=4096 -o $to/run /own/run.c

# The folder of each program says which call it is about.
find testcases -type f -perm -u+x ! -path '*/open_posix_testsuite/*' -printf '%f %h\n' |
    sed 's, testcases/, ,' | sort >$to/folders

# conformance/interfaces/kill/kill_1-1.run-test becomes posix/kill/1-1.
(cd testcases/open_posix_testsuite && find conformance functional -name '*.run-test' |
    tar -cf - -T - --transform='s,.*/\([^/]*\)/\(speculative/\)\?\1_\(.*\)\.run-test,posix/\1/\3,') |
    tar -xf - -C $to

# This says "not recognized" for scripts, and leaves them alone.
find $to -type f -perm -u+x -exec strip {} + 2>/dev/null || true

# What the programs load, at the same places as in Debian.
triple=$(gcc -dumpmachine)
libraries=/image/lib/$triple
mkdir -p "$libraries"
strip -o "$libraries/libltp.so" lib/libltp.so
needed() {
    find "$1" -type f -perm "$2" -exec readelf -d {} + 2>/dev/null |
        sed -n 's/.*(NEEDED).*\[\(.*\)\]/\1/p' | grep -v '^ld-linux' | sort -u
}
# glibc loads libgcc_s by itself when a thread ends early.
names="libgcc_s.so.1 $(needed $to -u+x)"
while [ -n "$names" ]; do
    for name in $names; do
        [ -e "$libraries/$name" ] || cp -L "/lib/$triple/$name" "$libraries/"
    done
    names=$(needed "$libraries" -u+r | while read -r name; do [ -e "$libraries/$name" ] || echo "$name"; done)
done
# The loader has to be where the programs look for it.
loader=$(readelf -l $to/run | sed -n 's/.*program interpreter: \(.*\)\]/\1/p')
mkdir -p "/image$(dirname "$loader")"
cp -L "$loader" "/image$loader"
