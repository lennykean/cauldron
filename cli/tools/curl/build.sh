#!/bin/sh
# build.sh LIBRARY OUTPUT ZLIB PCRE2 MBEDTLS CURL AUTHORITIES
#
# LIBRARY is our C library, OUTPUT the folder for the result, AUTHORITIES a list of certificates,
# and the others are source archives.
set -eu
library=$1 output=$2 zlib=$3 pcre2=$4 mbedtls=$5 curl=$6 authorities=$7
compiler=$library/bin/wosix-cc
here=$PWD
jobs=${JOBS:-3}

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
mkdir -p "$output/include" "$output/lib" "$output/image/bin" "$output/image/etc"

# Unpacks an archive into a folder of its own, and goes there.
unpack() {
  mkdir "$work/$1"
  tar -xf "$2" -C "$work/$1" --strip-components 1
  cd "$work/$1"
}

# Compiles source files next to each other: compile OPTION... -- FILE...
compile() {
  options=
  while [ "$1" != -- ]; do options="$options $1"; shift; done
  shift
  # shellcheck disable=SC2086
  printf '%s\n' "$@" | xargs -n 4 -P "$jobs" "$compiler" $options -c
}

# zlib, without the functions for whole .gz files.
unpack zlib "$zlib"
compile -O2 -- adler32.c compress.c crc32.c deflate.c infback.c inffast.c inflate.c inftrees.c trees.c uncompr.c zutil.c
llvm-ar rcs "$output/lib/libz.a" ./*.o
cp zlib.h zconf.h "$output/include"

# PCRE2, for `git grep -P`. It cannot make machine code here, so it interprets its patterns.
# The list of files is in its NON-AUTOTOOLS-BUILD.
unpack pcre2 "$pcre2"
cd src
cp config.h.generic config.h
cp pcre2.h.generic pcre2.h
cp pcre2_chartables.c.dist pcre2_chartables.c
rm pcre2_dftables.c pcre2_fuzzsupport.c pcre2_jit_test.c pcre2demo.c pcre2grep.c pcre2posix_test.c pcre2posix.c pcre2test.c
compile -O2 -DHAVE_CONFIG_H -DPCRE2_CODE_UNIT_WIDTH=8 -DPCRE2_STATIC -DSUPPORT_PCRE2_8 -DSUPPORT_UNICODE -- pcre2_*.c
llvm-ar rcs "$output/lib/libpcre2-8.a" ./*.o
cp pcre2.h "$output/include"

# mbedTLS, for HTTPS. It offers ChaCha20 before AES, which is five times faster without the help
# of the CPU. For servers that want AES, larger tables make that a third faster.
unpack mbedtls "$mbedtls"
config=tf-psa-crypto/include/psa/crypto_config.h
sed 's|^//\(#define MBEDTLS_GCM_LARGE_TABLE\)$|\1|' $config > config.new && mv config.new $config
grep -q '^#define MBEDTLS_GCM_LARGE_TABLE' $config
make -s -C library -j"$jobs" CC="$compiler" AR=llvm-ar RL=true CFLAGS=-O2 static
cp library/libmbedtls.a library/libmbedx509.a library/libmbedcrypto.a "$output/lib"
cp -R include/mbedtls tf-psa-crypto/include/* tf-psa-crypto/drivers/builtin/include/* "$output/include"

# libcurl and curl. configure.sh made curl_config.h, because probing takes a minute and needs a
# compiler that forgives more.
unpack curl "$curl"
for patch in "$here"/patches/*; do patch -s -p1 --fuzz=0 < "$patch"; done
cp "$here/curl_config.h" lib
flags="-O2 -DHAVE_CONFIG_H -DCURL_STATICLIB -I../include -I../lib -I$output/include"
mkdir objects
(
  cd objects
  # shellcheck disable=SC2086
  compile $flags -DBUILDING_LIBCURL -- ../lib/*.c ../lib/*/*.c
  llvm-ar rcs "$output/lib/libcurl.a" ./*.o
  rm ./*.o
  # Not the long manual, and not a program that is only for tests.
  rm -f ../src/tool_hugehelp.c ../src/curlinfo.c
  # shellcheck disable=SC2086
  compile $flags -I../src -- ../src/*.c ../src/toolx/*.c
  "$compiler" -o "$work/curl.wasm" ./*.o -L"$output/lib" -lcurl -lmbedtls -lmbedx509 -lmbedcrypto -lz
)
cp -R include/curl "$output/include"
wasm-opt --enable-bulk-memory --enable-nontrapping-float-to-int --enable-sign-ext --enable-mutable-globals \
  --enable-exception-handling --enable-multivalue --enable-reference-types \
  --strip-debug --strip-producers "$work/curl.wasm" -o "$output/image/bin/curl"
chmod 755 "$output/image/bin/curl"
cp "$authorities" "$output/image/etc/ca-certificates.crt"
