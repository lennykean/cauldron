// Measures the interpreter in wasm, built like the emulator.
//   node cpu/crates/arm64/examples/speed/wasm.mjs [seconds for each program]
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const cpu = fileURLToPath(new URL('../../../..', import.meta.url));
const seconds = Number(process.argv[2] ?? 2);
const features = ['atomics', 'bulk-memory', 'mutable-globals', 'sign-ext', 'nontrapping-fptoint', 'multivalue',
  'reference-types', 'simd128', 'relaxed-simd', 'tail-call'];
const allowed = ['threads', 'bulk-memory', 'multimemory', 'mutable-globals', 'simd', 'relaxed-simd', 'sign-ext',
  'nontrapping-float-to-int', 'reference-types', 'multivalue', 'tail-call'].map((name) => `--enable-${name}`);

/** Runs a tool of the project. tools/env.sh knows where they are. */
const run = (command, env = {}) => execFileSync('/bin/sh', ['-c', `. ../tools/env.sh && ${command}`],
  { cwd: cpu, stdio: ['ignore', 'ignore', 'inherit'], env: { ...process.env, ...env } });

run(`cargo build --release --quiet -j3 -p arm64 --example speed --target wasm32-unknown-unknown \
  -Zbuild-std=std,panic_abort 2>/dev/null`, {
  RUSTFLAGS: [`-Ctarget-feature=${features.map((name) => `+${name}`).join(',')}`, '-Cpanic=abort',
    ...['--import-memory', '--shared-memory', '--max-memory=1073741824'].map((flag) => `-Clink-arg=${flag}`),
  ].join(' '),
});

// The program only reads the check-in flag from the shared memory. In the emulator, this function
// becomes a part of the module too.
const work = `${cpu}/target/speed`;
mkdirSync(work, { recursive: true });
writeFileSync(`${work}/shared.wat`, `(module
  (import "env" "shared" (memory $shared 1 65536 shared))
  (func (export "load32") (param i32) (result i32) (i32.atomic.load $shared (local.get 0)))
  (func (export "copy_in") (param i32 i32 i32) unreachable)
  (func (export "copy_out") (param i32 i32 i32) unreachable)
  (func (export "load") (param i32 i32) (result i64) unreachable)
  (func (export "store") (param i32 i32 i64) unreachable)
  (func (export "compare_exchange") (param i32 i32 i64 i64) (result i64) unreachable)
  (func (export "change") (param i32 i32 i32 i64) (result i64) unreachable)
  (func (export "look_again") unreachable))`);
const compiled = `${cpu}/target/wasm32-unknown-unknown/release/examples/speed.wasm`;
run(`wasm-as ${allowed.join(' ')} ${work}/shared.wat -o ${work}/shared.wasm`);
run(`wasm-merge ${allowed.join(' ')} ${compiled} speed ${work}/shared.wasm shared-memory -o ${work}/merged.wasm`);
run(`wasm-opt ${allowed.join(' ')} -O3 ${work}/merged.wasm -o ${work}/speed.wasm`);
const bytes = readFileSync(`${work}/speed.wasm`);

const module = new WebAssembly.Module(bytes);
const { exports } = new WebAssembly.Instance(module, { env: {
  memory: new WebAssembly.Memory({ initial: 4096, maximum: 16384, shared: true }),
  shared: new WebAssembly.Memory({ initial: 1, maximum: 65536, shared: true }),
} });
console.log(`${(bytes.length / 1024).toFixed(0)} KB of wasm`);
const programs = [['integers', 200_000n], ['memory', 200_000n], ['sort', 10n], ['calls', 20n], ['text', 5_000n],
  ['doubles', 100_000n], ['lanes', 100_000n]];
for (const [program, [name, work]] of programs.entries()) {
  const instructions = Number(exports.count(program, work));
  // Many short runs, and the best one counts, because other programs use the PC too. The first ones
  // are slow until V8 has optimized the code.
  let best = Infinity;
  for (const end = performance.now() + seconds * 1000; performance.now() < end;) {
    const start = performance.now();
    exports.run(program, work);
    best = Math.min(best, performance.now() - start);
  }
  console.log(`${name.padStart(10)}: ${(instructions / best / 1000).toFixed(0).padStart(5)} million instructions per second`);
}
