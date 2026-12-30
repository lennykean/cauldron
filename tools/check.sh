#!/bin/bash
# Builds and tests everything that can be checked quickly. Goes on after a failure,
# and lists the results at the end. The output of each step is in .work/check.
#   tools/check.sh                        all steps
#   tools/check.sh kernel cpu machine:test  only these: all steps of a part, or a single one
#   CHECK_LINES=200 tools/check.sh cpu    shows more of the output of a step that fails
#   CHECK_TIME=3 tools/check.sh machine   gives each step three times as long, for a slower computer
#   CHECK_FILES=2 tools/check.sh machine  tests two files of the machine at once, and not five
# A new part adds its line at the end of this file.
cd "$(dirname "$0")/.." || exit 1
. tools/env.sh
root=$PWD
logs=$root/.work/check
mkdir -p "$logs"
wanted=("$@")
found=" "
failed=0
results=""

# is_wanted STEP: whether somebody asked for it, by its own name or by that of its part.
is_wanted() {
  [ ${#wanted[@]} = 0 ] && return 0
  local name answer=1
  for name in "${wanted[@]}"; do
    [ "$name" = "$1" ] || [ "$name" = "${1%%:*}" ] || continue
    found+="$name "
    answer=0
  done
  return $answer
}

# step NAME FOLDER SECONDS COMMAND
# With 5 GB, each step would wait for one of the few places for heavy tests, see limit.ts.
step() {
  is_wanted "$1" || return 0
  [ -e "$root/$2" ] || return 0
  local begin=$SECONDS verdict=ok
  local log="$logs/${1//:/-}.log"
  if ! (cd "$root/$2" && node "$root/tools/limit.ts" --memory=4900 --time=$(($3 * ${CHECK_TIME:-1})) sh -c "$4") > "$log" 2>&1; then
    verdict=FAILED
    failed=1
  fi
  printf -v line '%-7s %-18s %4ds' "$verdict" "$1" $((SECONDS - begin))
  echo "$line"
  [ $verdict = ok ] || tail -n "${CHECK_LINES:-15}" "$log" | sed 's/^/        /'
  results+="$line"$'\n'
}

# Installs a folder's packages if they are missing or outdated.
packages='{ [ node_modules/.package-lock.json -nt package-lock.json ] || npm ci --no-audit --no-fund --silent; }'

step kernel         kernel  600 './build-kernel.sh'
step kernel:calls   kernel  600 './build-kernel.sh && node test/linux-calls.mjs'
step kernel:test    kernel  900 "$packages && ./build-kernel.sh && ./build-programs.sh && node test/run.mjs"
step kernel:shared  kernel  200 'node test/shared-memory.mjs && node test/fork-tree.mjs'
step kernel:heap    kernel  400 'node test/heap.mjs'
step kernel:stack   kernel  400 'node test/stack.mjs'
step kernel:stress  kernel  600 'node test/stress.mjs'
step rust-std       kernel/rust-std 900 'node test/run.ts && node --test test/runner.test.ts && ./cargo.sh test -q --manifest-path test/Cargo.toml --target-dir ../build/rust-std-test --test cargo'
step cpu:test       cpu     900 'cargo test --workspace --exclude arm64 -q -j3 && cargo test -p arm64 -q -j3 --lib --test interpreter && cargo build -p arm64 -q -j3 --examples'
# These two compare with the computer's own CPU.
step cpu:hardware   cpu     900 'cargo test -p arm64 -q -j3 --test hardware'
step cpu:replay     cpu     900 'node test/build-trial.mjs && node test/translate/replay.mjs --runs=0.1'
step cpu:wasm       cpu     600 '[ ! -f build.mjs ] || node build.mjs'
step cpu:translate  cpu     600 'node test/build-trial.mjs && node test/translate/random.mjs --seconds=20 && node test/translate/growth.mjs'
step cpu:programs   cpu     600 'node test/build-trial.mjs && node test/translate/programs.mjs --seconds=60'
step images:wasm    images  600 'node scripts/build.ts wasm'
step bridge:build   bridge  900 'client/build.sh && CARGO_BUILD_JOBS=3 node build.mjs macos'
step machine:types  machine 200 "$packages && npm run -s typecheck"
# The tests run these. If they are older than the machine, dozens of tests fail for no reason.
programs='(cd ../kernel && ./build-kernel.sh && ./build-programs.sh) && (cd ../cpu && node build.mjs) && (cd ../images && node scripts/build.ts wasm)'
# Each file has machines of its own. With as many files at once as the PC has CPUs, they need more
# memory than a step may have.
step machine:test   machine 600 "$packages && $programs && node --test --test-concurrency=${CHECK_FILES:-5} \"test/*.test.ts\""
step images:test    images  900 'cargo test --workspace --exclude wci-fuse -q -j3'
# Its types include those of the machine and the extension.
step core:types     core    600 "(cd ../machine && $packages) && (cd ../extension && $packages) && $packages && node scripts/build.ts && npm run -s check"
step core:test      core    900 'cargo test --workspace --exclude wci-core-web -q -j3'
step cli:test       cli     900 'cargo test -q -j3'
# The terminal's own tests need the kernel and BusyBox, which takes a few minutes to build once.
step terminal:types cli/terminal 900 "(cd ../../core && node scripts/build.ts web) && (cd ../../machine && $packages) && $packages && npm run -s check"
step terminal:test  cli/terminal 900 "(cd ../../kernel && ./build-kernel.sh) && (cd ../../cpu && node build.mjs) && $packages && node --test test/terminal.test.ts test/completion.test.ts test/image.test.ts test/less.test.ts"
step link:types     cli/tools 200 "(cd ../../machine && $packages) && $packages && npm run -s check"
step link:test      cli/tools 900 "(cd ../../kernel && ./build-kernel.sh) && (cd ../../cpu && node build.mjs) && $packages && cargo test -q -j3 --manifest-path programs/Cargo.toml && node --test \"test/*.test.ts\""
# Compares our git with git on Linux. The first run builds it, which takes a few minutes.
step git            cli/tools/git 1200 '(cd ../../../kernel && ./build-kernel.sh) && (cd ../../../cpu && node build.mjs) && node test/compare.ts'
# curl and git, with a server on this PC and with Scry.
step git:network    cli/tools 900 '(cd ../../kernel && ./build-kernel.sh) && (cd ../../cpu && node build.mjs) && node --test curl/test/curl.test.ts git/test/network.test.ts'
# The story of the demo has the types of Puppeteer from there, and core/web needs the built engine.
engine='(cd ../core && node scripts/build.ts web)'
step tests:types    tests   900 "$engine && (cd ../editor && $packages) && (cd ../machine && $packages) && $packages && npm run -s check"
step tests:memory   tests   60 'CAULDRON_MIRROR=${CAULDRON_MIRROR:-127.0.0.1:5001} node --test story/memory.test.ts story/agent/registry.test.ts'
step tools          tools   300 'bash test/env.sh && node --test "test/*.test.ts"'
step templates      templates 30 'node check.ts'
step server:types   server  200 "$packages && npm run -s check"
step server:test    server  200 "$packages && npm run -s unit"
step scry:types     scry    200 "$packages && npx tsc -p ."
# Both include the views from desktop/ and the engine from core/. The editor also needs the machine.
# Its tests in Chrome need more, see tools/build.sh: npm run test:page && npm run test:machine
views="(cd ../desktop && $packages)"
machine="(cd ../machine && $packages)"
step desktop:types  desktop 300 "$machine && (cd ../extension && $packages) && $packages && npm run -s check"
# One test compares with Git. OLDER_GIT is a folder with a Git that has the rules that it expects.
step desktop:test   desktop 400 'PATH="${OLDER_GIT:+$OLDER_GIT:}$PATH" npm run -s unit'
step node:types     node    200 "$packages && npm run -s build && npm run -s typecheck"
step node:test      node    100 'npm run -s test'
step extension:types extension 900 "$engine && $views && $packages && npm run -s typecheck"
# The last one runs a container.
step extension:test  extension 900 "$programs && npm run -s test:shared && npm run -s test:tools && npm run -s test:git && npm run -s test:logins && CAULDRON_MIRROR=\${CAULDRON_MIRROR:-127.0.0.1:5001} npm run -s test:node-api"
step editor:types   editor  900 "$engine && $views && $machine && $packages && npm run -s check"
step preview:types  preview 200 "$packages && npm run -s typecheck"
step preview:test   preview 300 "$packages && npm run -s unit"
step bridge         bridge  600 'CARGO_BUILD_JOBS=3 node build.mjs check-macos'

# A check that ran nothing must not look like a good one.
for name in "${wanted[@]}"; do
  [[ "$found" == *" $name "* ]] || { results+="FAILED  There is no step or part with the name $name"$'\n'; failed=1; }
done

echo
[ $failed = 0 ] && echo "Everything is fine." || echo "$results" | grep FAILED
exit $failed
