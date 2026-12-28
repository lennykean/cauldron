// Builds cpu/dist/emulator*.wasm, the module that runs arm64 and x86-64 programs, linked for a few
// places in memory, and cpu/dist/translator.wasm, the translator without a program.
//   node cpu/build.mjs           optimized, about a minute. Takes the result of another worktree if there is one
//   node cpu/build.mjs --names   with function names, for stack traces and profiles
// See docs/machine.md for the memory layout that this has to result in.
import { execFile, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { allowed, sharedMemory } from './shared-memory.mjs';

const here = fileURLToPath(new URL('.', import.meta.url)).replace(/[\\/]$/, '');
const names = process.argv.includes('--names');

/**
 * Where the emulator can be: 32 MB from there on belong to it. The program is below. Each process gets the first
 * one that its program fits below, because its memory begins with everything up to there. The last two are for
 * programs that cannot be moved and reach far up. EMULATORS in machine/src/kernel.ts has the same places.
 */
const PLACES = { 'emulator-96m': 0x0600_0000, emulator: 0x0e00_0000, 'emulator-1g': 0x3e00_0000, 'emulator-3g': 0xbe00_0000 };

if (process.env.REUSE !== 'no') {
  const { status } = spawnSync(process.execPath, [
    `${here}/../tools/reuse.ts`, names ? 'emulator-names' : 'emulator',
    '--from', 'cpu/crates', 'cpu/Cargo.toml', 'cpu/Cargo.lock', 'cpu/build.mjs', 'cpu/link.sh', 'cpu/shared-memory.mjs',
    '--to', ...Object.keys(PLACES).map((place) => `cpu/dist/${place}.wasm`), 'cpu/dist/translator.wasm',
    '--', process.execPath, ...process.argv.slice(1),
  ], { stdio: 'inherit' });
  process.exit(status ?? 1);
}

/** Runs a tool of the project. tools/env.sh knows where they are. */
function run(command, options = {}) {
  return new Promise((resolve) => {
    execFile('/bin/sh', ['-c', `. ../tools/env.sh && ${command}`], {
      cwd: here, maxBuffer: 1 << 30, encoding: 'utf8', ...options,
    }, (error, stdout, stderr) => {
      process.stderr.write(stderr);
      if (error) process.exit(1); // The tool has said why.
      resolve(stdout);
    });
  });
}

// As in cpu/crates/linux/src/layout.rs.
/** What belongs to the emulator, with the stack of the main thread. Every process needs this memory. */
const SIZE = 0x0200_0000;
/** All of its static data has to fit in here. */
const DATA_SIZE = 0x0040_0000;
/** The most that a process's own memory can have. Only processes with memory behind the shared window need the last quarter. */
const MEMORY_END = 0xffff_0000;

const features = ['atomics', 'bulk-memory', 'mutable-globals', 'sign-ext', 'nontrapping-fptoint', 'multivalue',
  'reference-types', 'simd128', 'relaxed-simd', 'tail-call'];
const linked = `${here}/target/emulators${names ? '-with-names' : ''}`;
const linkArguments = [
  '--import-memory', '--export-memory=memory', '--shared-memory', `--max-memory=${MEMORY_END}`,
  // The first one is also what cargo gets.
  `--initial-memory=${PLACES['emulator-96m'] + SIZE}`, `--global-base=${PLACES['emulator-96m']}`,
  ...Object.entries(PLACES).map(([name, base]) => `--place=${base},${base + SIZE},${linked}/${name}.wasm`),
  // The linker's stack is never used, because every entry point changes to that of its thread.
  '--stack-first', '-zstack-size=65536',
  '--export=__heap_base', '--export-table', '--growable-table',
];
mkdirSync(linked, { recursive: true });
await run(`cargo build --release --quiet -j3 -p emulator --target wasm32-unknown-unknown \
  -Zbuild-std=core,alloc,compiler_builtins -Zbuild-std-features=compiler-builtins-mem`, {
  env: {
    ...process.env,
    RUSTFLAGS: [
      `-Clinker=${here}/link.sh`,
      `-Ctarget-feature=${features.map((name) => `+${name}`).join(',')}`,
      ...linkArguments.map((argument) => `-Clink-arg=${argument}`),
      ...(names ? ['-Cstrip=none', '-Cdebuginfo=0'] : ['-Cstrip=debuginfo']),
    ].join(' '),
  },
});

mkdirSync(`${here}/dist`, { recursive: true });
const work = mkdtempSync(`${here}/dist/build-`);
process.on('exit', () => rmSync(work, { recursive: true, force: true }));
writeFileSync(`${work}/shared-memory.wat`, sharedMemory());
await run(`wasm-as ${allowed} ${work}/shared-memory.wat -o ${work}/shared-memory.wasm`);
await Promise.all(Object.entries(PLACES).map(([name, base]) => finish(name, base)));
await buildTranslator();

/** Makes the module out of what the linker has made for one place. */
async function finish(name, base) {
  const [merged, optimized] = [`${work}/${name}-merged.wasm`, `${work}/${name}.wasm`];
  await run(`wasm-merge ${allowed} -g ${linked}/${name}.wasm emulator ${work}/shared-memory.wasm shared-memory -o ${merged}`);
  await keepData(merged, base + DATA_SIZE);
  // See `Dispatcher::go` in crates/translate for why these stay on their own.
  const separate = ['Dispatcher*3run', 'Dispatcher*2go', 'Dispatcher*9interpret', 'Dispatcher*9translate', 'Interpreted*3run']
    .map((name) => `--no-inline='*${name}*'`).join(' ');
  await run(`wasm-opt ${allowed} ${separate} -O3 ${names ? '-g' : ''} ${merged} -o ${optimized}`);
  check(name, readFileSync(optimized));
  renameSync(optimized, `${here}/dist/${name}.wasm`);
}

/** It has a memory of its own, so nothing about it is special. */
async function buildTranslator() {
  // The flags are different, so without its own folder everything would be built again each time.
  const target = `${here}/target/translator`;
  await run('cargo build --release --quiet -j3 -p translator --target wasm32-unknown-unknown', {
    env: {
      ...process.env,
      CARGO_TARGET_DIR: target,
      // The crates have functions with vector registers, even if this module does not call them.
      RUSTFLAGS: `-Ctarget-feature=+simd128,+relaxed-simd ${names ? '-Cstrip=none' : '-Cstrip=debuginfo'}`,
    },
  });
  const built = `${target}/wasm32-unknown-unknown/release/translator.wasm`;
  // The crates for the processors export functions for translated code. Without them, the
  // interpreter goes too.
  const exports = ['memory', 'reserve_code', 'reserve_targets', 'reserve_seen', 'translate'];
  writeFileSync(`${work}/exports.json`, JSON.stringify([
    { name: 'machine', root: true, reaches: exports }, ...exports.map((name) => ({ name, export: name })),
  ]));
  await run(`wasm-metadce ${allowed} ${names ? '-g' : ''} ${built} --graph-file=${work}/exports.json -o ${work}/translator.wasm`);
  await run(`wasm-opt ${allowed} -O3 ${names ? '-g' : ''} ${work}/translator.wasm -o ${work}/translator.wasm`);
  const { length } = readFileSync(`${work}/translator.wasm`);
  renameSync(`${work}/translator.wasm`, `${here}/dist/translator.wasm`);
  console.log(`translator.wasm: ${(length / 1024).toFixed(0)} KB`);
}

/**
 * The linker's `__wasm_init_memory` writes the static data when the first instance of a memory
 * is created, and then drops it from the instance. But an instance runs one program after the
 * other, in a memory that is cleared in between, and the next one can need another emulator. So
 * the data has to stay in the instance, and only `load_data` writes it, when a program starts.
 */
async function keepData(path, limit) {
  let text = await run(`wasm-dis ${allowed} ${path}`);
  const start = /\(start (\$\S+)\)/.exec(text)?.[1];
  const body = start && text.slice(text.indexOf(`(func ${start}\n`));
  // 0 means that nobody has written the data yet.
  const state = body && /i32\.atomic\.rmw\.cmpxchg\s+(?:\$\S+\s+)?\(i32\.const (-?\d+)\)/.exec(body)?.[1];
  const memory = /\(import "env" "memory" \(memory (\$\S+)/.exec(text)?.[1];
  if (!state || !memory) throw new Error('The linker writes the static data in another way now. keepData has to follow.');
  const global = /\(export "__heap_base" \(global (\S+)\)\)/.exec(text)?.[1];
  // The higher half of all addresses is negative here.
  const end = Number(text.split(`(global ${global} i32 (i32.const `)[1]?.split(')')[0]) >>> 0;
  if (!(end <= limit)) throw new Error(`The static data ends at ${end}, but it has to end before ${limit}`);
  const replace = (pattern, by) => {
    const changed = text.replace(pattern, by);
    if (changed === text) throw new Error(`There is no ${pattern} in the emulator`);
    text = changed;
  };
  replace(`(start ${start})`, '');
  replace(/\(data\.drop [^)]*\)/g, '(nop)');
  replace(`(i32.const ${0x10adda7a})`, `(i32.const 0)) (i32.atomic.store ${memory} (i32.const ${state}) (i32.const 0)) (call ${start}`);
  writeFileSync(`${path}.wat`, text);
  await run(`wasm-as ${allowed} -g ${path}.wat -o ${path}`);
}

/** Does the module look as docs/machine.md says? */
function check(name, bytes) {
  const module = new WebAssembly.Module(bytes);
  const exports = WebAssembly.Module.exports(module).map(({ name }) => name);
  for (const name of ['start', 'resume', 'forked', 'trapped', 'ranges', 'memory', '__indirect_function_table']) {
    if (!exports.includes(name)) throw new Error(`The emulator does not export ${name}`);
  }
  const memory = WebAssembly.Module.imports(module).find(({ name }) => name === 'memory');
  if (!memory) throw new Error('The emulator does not import its memory');
  console.log(`${name}.wasm: ${(bytes.length / 1024).toFixed(0)} KB`);
}
