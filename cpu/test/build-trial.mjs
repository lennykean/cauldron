// Builds what the tests of the translator need, into cpu/dist/trial.
//   node cpu/test/build-trial.mjs
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { allowed, sharedMemory } from '../shared-memory.mjs';

const cpu = fileURLToPath(new URL('..', import.meta.url)).replace(/[\\/]$/, '');
const out = `${cpu}/dist/trial`;

/** Runs a tool of the project. tools/env.sh knows where they are. */
function run(command, env = {}) {
  const { status } = spawnSync('/bin/sh', ['-c', `. ../tools/env.sh && ${command}`], {
    cwd: cpu, stdio: 'inherit', env: { ...process.env, ...env },
  });
  if (status !== 0) process.exit(1); // The tool has said why.
}

const features = ['atomics', 'bulk-memory', 'mutable-globals', 'sign-ext', 'nontrapping-fptoint', 'multivalue',
  'reference-types', 'simd128', 'relaxed-simd', 'tail-call'];
// As for the emulator, but the stack is below the program.
const linkArguments = ['--import-memory', '--export-memory=memory', '--shared-memory', `--initial-memory=${0x1000_0000}`,
  `--max-memory=${0xffff_0000}`, `--global-base=${0x0e00_0000}`, '--stack-first', `-zstack-size=${1 << 20}`,
  '--export=__heap_base', '--export-table', '--growable-table'];

mkdirSync(out, { recursive: true });
run(`cargo build --release --quiet -j3 -p trial --target wasm32-unknown-unknown \
  -Zbuild-std=core,alloc,compiler_builtins -Zbuild-std-features=compiler-builtins-mem`, {
  // The flags are different, so without its own folder everything would be built again each time.
  CARGO_TARGET_DIR: `${cpu}/target/trial`,
  RUSTFLAGS: [
    // wasm's own operations can return any NaN. Here they do, so that tests notice if a program sees one. On an
    // arm64 PC, it would usually be the right one by chance.
    '--cfg strange_nans',
    `-Ctarget-feature=${features.map((name) => `+${name}`).join(',')}`,
    ...linkArguments.map((argument) => `-Clink-arg=${argument}`),
  ].join(' '),
});
copyFileSync(`${cpu}/target/trial/wasm32-unknown-unknown/release/trial.wasm`, `${out}/trial.wasm`);
writeFileSync(`${out}/shared-memory.wat`, sharedMemory());
run(`wasm-as ${allowed} dist/trial/shared-memory.wat -o dist/trial/shared-memory.wasm`);
run(`wasm-as ${allowed} crates/trial/src/compare.wat -o dist/trial/compare.wasm`);
run(`wat2wasm --enable-threads ../machine/src/slots.wat -o dist/trial/slots.wasm`);
