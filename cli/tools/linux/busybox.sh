# Runs in an empty directory on Linux, or in a fresh Alpine container on a Mac.
# Only the two output files go back through stdout.
set -eu
exec 3>&1 >&2
mkdir src
cd src
tar -xf -
export LC_ALL=C SOURCE_DATE_EPOCH=1796118733
work=$PWD

if [ -f musl-*.tar.gz ]; then
  # Build against musl even on hosts with glibc. Only kernel headers come from the host.
  tar -xzf musl-*.tar.gz
  (
    cd musl-*/
    CC=gcc ./configure --prefix="$work/sysroot" --disable-shared --enable-wrapper=gcc >/dev/null
    make -s -j3 install
  )
  compiler=$work/sysroot/bin/musl-gcc
  headers="-idirafter /usr/include/$(gcc -print-multiarch) -idirafter /usr/include"
else
  apk add --quiet --no-cache build-base linux-headers patch perl
  compiler=gcc
  headers=
fi

tar -xjf busybox-*.tar.bz2
cd busybox-*/
for file in ../*.patch; do patch --quiet --strip=1 --fuzz=0 < "$file"; done

# Linux has fork, so the shell and the applets can share one executable.
make allnoconfig >build.log 2>&1
awk -F= '/^CONFIG_/ && $1 != "CONFIG_NOMMU" && $1 != "CONFIG_SH_IS_NONE" && !seen[$1]++' \
  ../shell.config ../tools.config > merged.config
cat .config >> merged.config
mv merged.config .config
yes '' | make oldconfig >>build.log 2>&1
if ! make -j3 CC="$compiler" CONFIG_EXTRA_CFLAGS="$headers" busybox >>build.log 2>&1; then
  tail -100 build.log
  exit 1
fi
make CC="$compiler" busybox.links >>build.log 2>&1
sort -o busybox.links busybox.links
tar -cf - busybox busybox.links >&3
