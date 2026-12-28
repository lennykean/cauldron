#!/bin/sh
# Prints the folder with OpenSSL for wasm: lib/libcrypto.a, lib/libssl.a and include/. If it is not there, this builds it
# first, in about a minute. It is the version in Node's own source, without any change.
# All worktrees share the result, in .cache/node-openssl.
set -eu
cd "$(dirname "$0")"
. ../../tools/env.sh
source=$(../source.sh)/deps/openssl/openssl
library=$(../../kernel/libc/sysroot.sh)
# Nothing of these can work here, or nobody asks for it.
options="no-shared no-asm no-threads no-sock no-dso no-engine no-async no-tests no-apps no-ui-console no-afalgeng no-module
  no-legacy no-quic no-ssl3 no-comp no-docs no-secure-memory no-autoload-config no-posix-io no-dgram no-http no-cmp"
# The seed comes from openssl.c. OPENSSL_AES_CONST_TIME: AES without tables, so that its time says nothing about the key.
# The paths are the ones that Node shows in its errors.
flags="--target=wasm32-unknown-unknown -O3 -msimd128 -mbulk-memory -mnontrapping-fptoint -mreference-types -nostdlibinc -w \
  -DOPENSSL_AES_CONST_TIME"
key=$({ echo "$source $library $options $flags"; cat openssl.sh; clang --version; } | shasum -a 256 | cut -c 1-16)
built=$CAULDRON_MAIN/.cache/node-openssl/$key
if [ ! -d "$built" ]; then
  echo "Building OpenSSL for wasm" >&2
  mkdir -p "$built.$$"
  trap 'rm -rf "$built.$$"' EXIT
  cp -R "$source" "$built.$$/openssl"
  # Node's archive leaves these out, but the configuration reads their lists.
  for folder in doc test; do
    mkdir -p "$built.$$/openssl/$folder"
    : > "$built.$$/openssl/$folder/build.info"
  done
  mkdir "$built.$$/build"
  cd "$built.$$/build"
  cat > ../cauldron.conf <<END
my %targets = ('cauldron' => {
  inherit_from => ['BASE_unix'], CC => 'clang', AR => 'llvm-ar', RANLIB => 'true',
  cflags => '$(echo $flags) -isystem $library/include -fmacro-prefix-map=../openssl/=../deps/openssl/openssl/',
  bn_ops => 'BN_LLONG RC4_CHAR', thread_scheme => '(unknown)', dso_scheme => '', ex_libs => '',
});
END
  {
    perl ../openssl/Configure --config=../cauldron.conf cauldron --openssldir=/etc/ssl --with-rand-seed=none $options
    make -s -j3 build_generated libcrypto.a libssl.a
  } > build.log 2>&1 || { tail -20 build.log >&2; exit 1; }
  mkdir ../lib
  mv libcrypto.a libssl.a ../lib
  cp -R ../openssl/include ..
  cp -R include/. ../include
  cd ../..
  rm -rf "$built.$$/openssl" "$built.$$/build" "$built.$$/cauldron.conf"
  if [ -d "$built" ]; then rm -rf "$built.$$"; else mv "$built.$$" "$built"; fi
fi
echo "$built"
