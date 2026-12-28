#!/bin/sh
# Writes curl_config.h: what curl's configure finds out about wosix. Only for a new release of
# curl, because this takes minutes. build.sh takes the file as it is.
set -eu
cd "$(dirname "$0")"
. ../../../tools/env.sh
. ./archive.sh
. ./VERSIONS
here=$PWD
library=$(sh ../../../kernel/libc/sysroot.sh)
libraries=$(sh ./libraries.sh)
curl=$(archive "$curl_url" "$curl_sha256")

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
mkdir "$work/curl"
tar -xf "$curl" -C "$work/curl" --strip-components 1

# configure looks for functions by calling them with a wrong signature. wosix-cc takes that for
# the mistake that it is.
sed -e "s|^here=.*|here=$library|" -e 's/ -Wl,--fatal-warnings//' "$library/bin/wosix-cc" > "$work/cc"
chmod +x "$work/cc"
cd "$work/curl"
# eventfd is in the C library, but wosix does not have it. gzread is how curl looks for zlib, and
# our zlib leaves it out, because nobody uses it.
ac_cv_func_eventfd=no ac_cv_header_sys_eventfd_h=no ac_cv_lib_z_gzread=yes ./configure -q --host=wasm32-unknown-none --prefix=/opt/cauldron \
  CC="$work/cc" AR=llvm-ar RANLIB=llvm-ranlib NM=llvm-nm CFLAGS=-O2 --disable-shared --enable-static \
  --with-mbedtls="$libraries" --with-zlib="$libraries" --without-libpsl --without-libidn2 --without-brotli --without-zstd \
  --disable-threaded-resolver --disable-ldap --disable-docs --with-ca-bundle=/opt/cauldron/etc/ca-certificates.crt
sed 's/^#define CURL_OS .*/#define CURL_OS "wosix"/' lib/curl_config.h > "$here/curl_config.h"
