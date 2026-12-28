#!/bin/bash
# Builds one variant of Blink to wasm. Runs inside the cauldron-cpu-emsdk container.
# usage: build.sh VARIANT [extra compiler flags]
#        TRACE=1 build.sh ...  includes the system call trace (-s -e)
#        SKIP=0001 build.sh ... leaves out a patch, to see what it does
#
#   stock    Blink as it is, only switching off what cannot work in a browser
#   single   with our patches, one thread per process
#   fork     like single, plus an experiment with fork(), see src/fork.js
#   direct   like single, but memory accesses go straight to wasm memory
#   threads  the same, but threads work. Needs shared memory
#   proxied  like threads, but the main program also gets its own thread, which
#            keeps Emscripten's thread free to wait on its behalf. Node needs it
#   stats    like single, but counts instructions (slower)
#   debug    threads, plus Blink's system call trace (-s -e) and assertions
#   other    like single, for experiments with extra flags
set -e
variant=$1; shift
src=/build/$variant
out=/work/web/dist
off="--disable-jit --disable-backtrace --disable-disassembler --disable-sockets --disable-fork"
opt="-O3 -flto -msimd128 -sSUPPORT_LONGJMP=wasm"
cppflags="-DNDEBUG -D_FILE_OFFSET_BITS=64 -D_DEFAULT_SOURCE -D_GNU_SOURCE"
caches="-DkIcacheSize=16384 -DkTlbSize=1024"
link="" exit=0 js=""
patches=/work/patches/*.patch
case $variant in
  stock) off="$off --disable-threads" patches="" caches="" ;;
  fork*) off="$off --disable-threads" cppflags="$cppflags -DHAVE_FORK" js="--js-library /work/src/fork.js" ;;
  direct*) off="$off --disable-threads" cppflags="$cppflags -DBLINK_WASM_DIRECT" ;;
  threads) opt="$opt -pthread" link="-sPTHREAD_POOL_SIZE=8 -sPTHREAD_POOL_SIZE_STRICT=2" ;;
  proxied) opt="$opt -pthread" link="-sPTHREAD_POOL_SIZE=12 -sPROXY_TO_PTHREAD" exit=1 ;;
  stats) off="$off --disable-threads" cppflags="${cppflags/-DNDEBUG /}" ;;
  debug*) opt="${opt/-flto /} -pthread" cppflags="${cppflags/-DNDEBUG /}" link="-sPTHREAD_POOL_SIZE=16 -sPROXY_TO_PTHREAD" exit=1 ;;
  *) off="$off --disable-threads" ;;
esac
[ -n "$TRACE" ] && cppflags="${cppflags/-DNDEBUG /}" opt="${opt/-flto /}"
opt="$opt $caches $*"

rm -f "$out/$variant.mjs" "$out/$variant.wasm"  # never leave an old build behind

if [ ! -f "$src/config.mk" ]; then
  rm -rf "$src"
  mkdir -p "$src"
  tar -xzf /work/third_party/blink-src.tar.gz -C "$src" --strip-components=1
  for p in $patches; do
    [ -n "$SKIP" ] && [[ $p == *"$SKIP"* ]] || patch -s -d "$src" -p1 <"$p"
  done
  # Configure's checks are run with Node. The one for threads needs a spare worker.
  (cd "$src" && CC=emcc AR=emar CONFIG_RUNNER=node MODE=web CFLAGS="$opt" CPPFLAGS="$cppflags" \
    LDFLAGS="${link:+-sPTHREAD_POOL_SIZE=2 -sEXIT_RUNTIME=1}" ./configure $off) >"$src/configure.txt" 2>&1
  [ -f "$src/config.mk" ] || { tail -20 "$src/configure.txt"; exit 1; }
fi

make -C "$src" -j4 MODE=web o/web/blink/blink.o o/web/blink/blink.a >"$src/make.txt" 2>&1 || { echo "$variant failed:"; grep -A3 "error:" "$src/make.txt" | head -20; exit 1; }

mkdir -p "$out"
emcc $opt $link \
  -sMODULARIZE -sEXPORT_ES6 -sEXPORT_NAME=createBlink -sENVIRONMENT=web,worker,node \
  -sINVOKE_RUN=0 -sEXIT_RUNTIME=$exit \
  -sALLOW_MEMORY_GROWTH -sINITIAL_MEMORY=16MB -sMAXIMUM_MEMORY=1GB -sSTACK_SIZE=1MB \
  -sFORCE_FILESYSTEM -sEXPORTED_RUNTIME_METHODS=FS,callMain,HEAPU8,ENV \
  ${patches:+--js-library /work/src/eventfd.js} $js "$src/o/web/blink/blink.o" "$src/o/web/blink/blink.a" -lm $LINK -o "$out/$variant.mjs" 2>&1 | grep -v "unknown -z" || true
echo "$variant: $(stat -c %s "$out/$variant.wasm") bytes wasm, $(stat -c %s "$out/$variant.mjs") bytes js"
