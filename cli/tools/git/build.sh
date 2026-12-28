#!/bin/sh
# build.sh SOURCES LIBRARY LIBRARIES OUTPUT
#
# SOURCES is git's archive, LIBRARY our C library, LIBRARIES what ../curl/libraries.sh prints,
# and OUTPUT the folder for the result.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
sources=$1 library=$2 libraries=$3 output=$4

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
mkdir "$work/git" "$work/stage"
tar -xJf "$sources" -C "$work/git" --strip-components 1
cd "$work/git"
for change in "$here"/patches/*.patch; do
  patch --quiet --strip=1 --fuzz=0 < "$change"
done
cp "$here/config.mak" .

# git's Makefile uses SHELL_PATH for its own commands too. The other two are for the result.
shell=/opt/cauldron/bin/sh
build() {
  make -j"${JOBS:-3}" "$@" \
    uname_S=wosix uname_M=wasm32 uname_O=wosix uname_R=1 uname_V=1 \
    SHELL_PATH=/bin/sh SHELL_PATH_SQ=$shell SHELL_PATH_CQ="\"$shell\"" \
    CC="$library/bin/wosix-cc" AR=llvm-ar HOSTCC=cc \
    ZLIB_PATH="$libraries" LIBPCREDIR="$libraries" CURL_CFLAGS="-I$libraries/include -DCURL_STATICLIB" \
    CURL_LDFLAGS="-L$libraries/lib -lcurl -lmbedtls -lmbedx509 -lmbedcrypto -lz" >> build.log 2>&1 && return
  grep -B 2 -A 4 -E 'error|undefined|\*\*\*' build.log | head -100
  exit 1
}
build all
# It would call rm for each of 150 links that are not there yet, which can take minutes.
build install DESTDIR="$work/stage" RM=true

cd "$work/stage/opt/cauldron"
# These were there already, as copies.
for name in receive-pack upload-archive upload-pack; do ln -sf git "bin/git-$name"; done
for name in remote-https remote-ftp remote-ftps http-fetch; do ln -sf git-remote-http "libexec/git-core/git-$name"; done
# Programs for servers and mail, and those that only say that they need Perl. The completions
# belong to shells that we do not have.
rm -r share/bash-completion bin/git-cvsserver bin/git-shell bin/scalar
(
  cd libexec/git-core
  rm -f git-archimport git-cvs* git-daemon git-http-backend git-imap-send git-instaweb git-p4 \
    git-send-email git-shell git-svn scalar
)
find . -type f -perm -u+x | while read -r file; do
  # Only programs, not scripts.
  [ "$(head -c 4 "$file" | od -An -tx1 | tr -d ' ')" = 0061736d ] || continue
  wasm-opt --enable-bulk-memory --enable-nontrapping-float-to-int --enable-sign-ext --enable-mutable-globals \
    --enable-exception-handling --enable-multivalue --enable-reference-types \
    --strip-debug --strip-producers "$file" -o "$file"
done
mv "$work/stage/opt/cauldron" "$output"
