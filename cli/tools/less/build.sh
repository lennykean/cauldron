#!/bin/sh
# build.sh SOURCES LIBRARY OUTPUT
#
# SOURCES is less's archive, LIBRARY our C library, and OUTPUT the folder for the result.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
sources=$1 library=$2 output=$3
compiler=$library/bin/wosix-cc
jobs=${JOBS:-3}

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
mkdir -p "$work/less" "$output/bin" "$output/share/licenses/less"
tar -xzf "$sources" -C "$work/less" --strip-components 1
cd "$work/less"
cp "$here/defines.h" "$here/termcap.h" "$here/termcap.c" .

sources_list="
  main.c screen.c brac.c ch.c charset.c cmdbuf.c
  command.c cvt.c decode.c edit.c evar.c filename.c forwback.c
  help.c ifile.c input.c jump.c
  line.c linenum.c lmsg.c
  lsystem.c mark.c optfunc.c option.c opttbl.c os.c
  output.c pattern.c position.c prompt.c search.c signal.c
  tags.c ttyin.c version.c xbuf.c lesskey_parse.c termcap.c
"
# shellcheck disable=SC2086
printf '%s\n' $sources_list | xargs -n 4 -P "$jobs" \
  "$compiler" -O2 -I. -DBINDIR='"/opt/cauldron/bin"' -DLIBEXECDIR='"/opt/cauldron/libexec"' -DSYSDIR='"/etc"' -c

"$compiler" -o "$work/less.wasm" ./*.o
wasm-opt --enable-bulk-memory --enable-nontrapping-float-to-int --enable-sign-ext --enable-mutable-globals \
  --enable-exception-handling --enable-multivalue --enable-reference-types \
  --strip-debug --strip-producers "$work/less.wasm" -o "$output/bin/less"
chmod 755 "$output/bin/less"
cp "$work/less/LICENSE" "$output/share/licenses/less/LICENSE"
