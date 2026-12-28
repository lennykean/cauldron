#!/bin/sh
# Builds the C libraries that Node uses, from Node's own sources, as WebAssembly. None of them may import anything but
# the functions of ours that are named here.
#   native/build.sh            writes dist/native/*.wasm
set -eu
cd "$(dirname "$0")"
. ../../tools/env.sh
source=$(../source.sh)
deps=$source/deps
library=$(../../kernel/libc/sysroot.sh)
out=../dist/native
mkdir -p "$out"

compile() {
  clang --target=wasm32-unknown-unknown -O3 -msimd128 -mbulk-memory -mnontrapping-fptoint -mreference-types \
    -nostdlibinc -isystem "$library/include" -DNDEBUG -w "$@"
}

# The compiler may not notice what these functions do, because it would replace them by calls of themselves.
heap=$out/heap.o
trap 'rm -f "$heap" "$out/blocked-keys.h"' EXIT
compile -fno-builtin -c heap.c -o "$heap"

# build NAME IMPORTS EXPORTS [OPTION | FILE]...
build() {
  name=$1 imports=$2 exports=$3
  shift 3
  set -- "$@" $(for export in malloc free $exports; do echo "-Wl,--export=$export"; done)
  compile -fno-builtin-malloc -nostdlib -Wl,--no-entry -Wl,--gc-sections -Wl,--strip-all -Wl,-z,stack-size=${stack:-65536} \
    -Wl,--stack-first "$heap" "$@" "$library/lib/libc.a" "$library/lib/libcompiler-rt.a" -o "$out/$name.wasm"
  found=$(wasm-objdump -x -j Import "$out/$name.wasm" 2>/dev/null | sed -n 's/^ - .* <- //p' | tr '\n' ' ')
  if [ "$found" != "$imports" ]; then
    echo "$name.wasm imports '$found' and not '$imports'" >&2
    exit 1
  fi
  echo "node/dist/native/$name.wasm: $(($(wc -c < "$out/$name.wasm") / 1024)) KB"
}

z=$deps/zlib
build zlib "" "zlib_new zlib_deflate_init zlib_inflate_init deflate inflate deflateEnd inflateEnd deflateReset inflateReset \
  deflateParams deflateSetDictionary inflateSetDictionary crc32" \
  -I"$z" -DCPU_NO_SIMD -DHAVE_STDARG_H zlib.c \
  "$z/adler32.c" "$z/crc32.c" "$z/deflate.c" "$z/inffast.c" "$z/inflate.c" "$z/inftrees.c" "$z/trees.c" "$z/zutil.c" \
  "$z/cpu_features.c"

b=$deps/brotli/c
build brotli "" "encoder_new decoder_new encoder_run decoder_run encoder_dictionary decoder_dictionary decoder_error \
  BrotliEncoderSetParameter BrotliDecoderSetParameter BrotliEncoderDestroyInstance BrotliDecoderDestroyInstance \
  BrotliEncoderDestroyPreparedDictionary BrotliDecoderGetErrorCode" \
  -I"$b/include" brotli.c "$b"/common/*.c "$b"/dec/*.c "$b"/enc/*.c

h=$deps/llhttp
build llhttp "parser.event parser.piece " "parser_new parser_init llhttp_execute llhttp_finish llhttp_pause llhttp_resume \
  llhttp_resume_after_upgrade llhttp_should_keep_alive llhttp_get_method llhttp_get_status_code llhttp_get_http_major \
  llhttp_get_http_minor llhttp_get_upgrade llhttp_get_error_pos llhttp_get_error_reason llhttp_errno_name" \
  -I"$h/include" -I"$h/src" llhttp.c "$h/src/http.c" "$h/src/llhttp.c"

# Keys that Node trusts in no case are a table of numbers in its source.
sed -n '/ kBlockedSPKIs\[\] = {$/,/^};$/p' "$source/src/crypto/crypto_context.cc" | sed '1d;$d' > "$out/blocked-keys.h"
[ "$(grep -c '{0x' "$out/blocked-keys.h")" -ge 8 ] || { echo "Node's source has no list of blocked keys any more" >&2; exit 1; }

o=$(./openssl.sh)
# All functions of these files that are not static, and those of OpenSSL that need nothing around them.
functions=$(cat openssl.c keys.c crypto.c | sed -n '/^static/!s/^[A-Za-z][A-Za-z0-9_ ]*[ *]\([a-z][a-z0-9_]*\)(.*) {.*$/\1/p' | grep -v '^wosix_')
stack=262144 build openssl "openssl.now openssl.random openssl.hello openssl.session openssl.resume openssl.status openssl.secret_line \
openssl.handshake openssl.certificate openssl.protocol openssl.server_key openssl.client_key " \
  "$functions BIO_free ERR_clear_error ERR_get_error ERR_peek_error ERR_peek_last_error ERR_set_mark ERR_pop_to_mark ERR_error_string_n \
  ERR_lib_error_string ERR_reason_error_string SSL_SESSION_free SSL_export_keying_material SSL_free SSL_get_error \
  SSL_get_session SSL_get_version SSL_get_servername SSL_is_init_finished SSL_read SSL_renegotiate SSL_session_reused \
  SSL_set_alpn_protos SSL_set_session SSL_set_session_id_context SSL_shutdown SSL_use_psk_identity_hint SSL_write \
  SSL_get0_group_name SSL_get_certificate X509_STORE_free X509_STORE_new X509_STORE_set_flags \
  X509_check_email X509_check_ip X509_free X509_up_ref X509_verify_cert_error_string EVP_PKEY_free EVP_PKEY_eq EVP_PKEY_get_bits \
  EVP_CIPHER_CTX_new EVP_CIPHER_CTX_free EVP_CIPHER_CTX_ctrl EVP_CIPHER_CTX_set_flags EVP_CIPHER_CTX_set_key_length \
  EVP_CIPHER_CTX_set_padding EVP_CipherInit_ex EVP_CipherUpdate EVP_CipherFinal_ex EVP_CIPHER_get_mode EVP_CIPHER_get_nid \
  EVP_CIPHER_get_key_length EVP_CIPHER_get_iv_length EVP_CIPHER_get_block_size EVP_MD_CTX_free EVP_DigestUpdate" \
  -I"$out" -I"$source/src" -I"$o/include" openssl.c keys.c crypto.c nothing.c "$o/lib/libssl.a" "$o/lib/libcrypto.a"
