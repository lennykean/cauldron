#!/bin/sh
# Compares the program for wosix with Docker's client. `cargo test --test docker` does that with
# the one for this PC. Each command line has a container of our kernel to itself, in Node, so all of
# them take about 20 minutes.
#   cli/tests/on-wosix.sh [SCENARIO...]
# One line in `running` closes its output. That one fails here, because run.mjs cannot tell a program
# that nobody reads its output any more.
set -eu
cd "$(dirname "$0")/.."
. ../tools/env.sh
rust=$(cd ../kernel/rust-std && pwd)
folder=$PWD/target/on-wosix
mkdir -p "$folder"
[ -f ../kernel/build/babayaga.wasm ] || ../kernel/build-kernel.sh
"$rust/build.sh" . "$folder/cauldron.wasm"
# A program sees the name that it was started with.
ln -sf cauldron.wasm "$folder/docker.wasm"
# In HOME/.. are all files of a test, and the socket of the engine.
cat > "$folder/cauldron" <<SCRIPT
#!/bin/sh
export WOSIX_FOLDER="\${HOME%/*}" WOSIX_SYSROOT="$("$rust/sysroot.sh")"
exec "$(command -v node)" --max-old-space-size=1000 -- "$rust/run.mjs" "$folder/\${0##*/}.wasm" "\$@"
SCRIPT
chmod +x "$folder/cauldron"
export CAULDRON_PROGRAM="$folder/cauldron" CAULDRON_PC=host.docker.internal
exec cargo test -j3 --test docker -- --test-threads=3 "$@"
