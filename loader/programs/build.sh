#!/bin/sh
# Compiles the test programs. Runs inside the wasi-sdk container.
# These are ordinary builds: nothing in them prepares for check-ins or fork.
set -e
CC="/opt/wasi-sdk/bin/clang --target=wasm32-wasip1"
OUT=/work/build/programs
SRC=/tmp/src
cd /work/programs
for archive in /work/third_party/*.tar.gz; do
  name=$(basename "$archive" .tar.gz)
  mkdir -p "$SRC/$name"
  tar xzf "$archive" -C "$SRC/$name" --strip-components=1
done
SQLITE=$SRC/sqlite-autoconf-3550000
ZLIB=$SRC/zlib-1.4
LUA=$SRC/lua-5.4.9/src

echo "arith matmul fib"
for name in arith matmul fib; do $CC -O2 -s bench/$name.c -o $OUT/$name.wasm; done

echo "zlib"
$CC -O2 -s -I$ZLIB bench/zlib_bench.c \
  $ZLIB/adler32.c $ZLIB/compress.c $ZLIB/crc32.c $ZLIB/deflate.c $ZLIB/inffast.c \
  $ZLIB/inflate.c $ZLIB/inftrees.c $ZLIB/trees.c $ZLIB/uncompr.c $ZLIB/zutil.c \
  -o $OUT/zlib.wasm

echo "sqlite"
$CC -O2 -s -Iinclude -I$SQLITE -DSQLITE_THREADSAFE=0 -DSQLITE_OMIT_LOAD_EXTENSION -DSQLITE_DEFAULT_MEMSTATUS=0 \
  bench/sqlite_bench.c $SQLITE/sqlite3.c -o $OUT/sqlite.wasm

echo "lua"
LUA_FILES="$LUA/lapi.c $LUA/lcode.c $LUA/lctype.c $LUA/ldebug.c $LUA/ldo.c $LUA/ldump.c
  $LUA/lfunc.c $LUA/lgc.c $LUA/llex.c $LUA/lmem.c $LUA/lobject.c $LUA/lopcodes.c $LUA/lparser.c
  $LUA/lstate.c $LUA/lstring.c $LUA/ltable.c $LUA/ltm.c $LUA/lundump.c $LUA/lvm.c $LUA/lzio.c
  $LUA/lauxlib.c $LUA/lbaselib.c $LUA/ltablib.c $LUA/lstrlib.c $LUA/lmathlib.c"
EMULATE="-D_WASI_EMULATED_SIGNAL -D_WASI_EMULATED_PROCESS_CLOCKS"
EMULATE_LIBS="-lwasi-emulated-signal -lwasi-emulated-process-clocks"
$CC -O2 -s -std=gnu23 -Iinclude -Iinclude/no-setjmp -I$LUA $EMULATE -Dluai_jmpbuf=int '-DLUAI_THROW(L,c)=abort()' '-DLUAI_TRY(L,c,a)={a}' \
  -include stdlib.h bench/lua_bench.c $LUA_FILES $EMULATE_LIBS -o $OUT/lua.wasm

# The same with setjmp and longjmp, once with each kind of wasm exceptions.
for legacy in true false; do
  $CC -O2 -s -std=gnu23 -Iinclude -I$LUA $EMULATE -mllvm -wasm-enable-sjlj -mllvm -wasm-use-legacy-eh=$legacy \
    bench/lua_bench.c $LUA_FILES -lsetjmp $EMULATE_LIBS -o $OUT/lua_sjlj_legacy_$legacy.wasm
done
mv $OUT/lua_sjlj_legacy_true.wasm $OUT/lua_sjlj_old.wasm
mv $OUT/lua_sjlj_legacy_false.wasm $OUT/lua_sjlj_new.wasm

echo "demos"
for file in demo/*.c; do
  case $file in *tail_*) extra=-mtail-call ;; *) extra= ;; esac
  $CC -O2 -s $extra -Iinclude "$file" -o "$OUT/demo_$(basename "$file" .c).wasm"
done
# C++ exceptions, once in each kind
for kind in "new false" "old true"; do
  set -- $kind
  /opt/wasi-sdk/bin/clang++ --target=wasm32-wasip1 -O2 -s -fwasm-exceptions -mllvm -wasm-use-legacy-eh=$2 \
    demo/exceptions.cpp -lunwind -o "$OUT/demo_exceptions_$1.wasm"
done
