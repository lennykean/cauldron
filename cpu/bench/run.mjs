// Measures translated code. The programs in programs.c and numbers.c are compiled for arm64 Linux and for this
// PC, with the same options. Before that: node cpu/test/build-trial.mjs
//   node cpu/bench/run.mjs [NAMES...]
//   node cpu/bench/run.mjs --interpreter    also without translation
//   node cpu/bench/run.mjs --chrome         in a worker of Chrome instead of Node
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { files as moduleFiles } from '../test/translate/trial.mjs';
import { measure } from './measure.mjs';

/** The size for each program: about 10 ms on a Mac with an M2 Max. */
const programs = {
  sieve: 2_000_000, matrix: 200, copy: 100, sha256: 40_000, fib: 31, sort: 100_000, tree: 30_000, hash: 300_000,
  bytecode: 400_000, json: 20_000,
  // In numbers.c
  planets: 50_000, mandelbrot: 200, convert: 2_000_000, singles: 200, text: 60_000, pixels: 5_000,
};

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { interpreter: { type: 'boolean' }, chrome: { type: 'boolean' }, steps: { type: 'boolean' }, rounds: { type: 'string', default: '40' } },
});
const here = fileURLToPath(new URL('.', import.meta.url));
const dist = fileURLToPath(new URL('../dist/trial/', import.meta.url));

/** Runs a tool of the project. tools/env.sh knows where they are. */
function run(...command) {
  const { status, stdout, stderr } = spawnSync('/bin/sh', ['-c', `. ../../tools/env.sh && ${command.flat().join(' ')}`], { cwd: here, encoding: 'utf8' });
  if (status !== 0) throw new Error(`${command.flat().join(' ')} failed: ${stderr}`);
  return stdout;
}

const options = ['-O2', '-fno-stack-protector'];
/** The options of each file. */
const files = {
  // Without vector registers, because compilers also use them to copy memory. The other file is for that.
  'programs.c': ['-mgeneral-regs-only'],
  // Only what the source calls a fused multiplication is one, so every compiler gets the same results. And there
  // is no C library, which would have the function that sets errno for a square root.
  'numbers.c': ['-ffp-contract=off', '-fno-math-errno'],
};
mkdirSync(`${dist}bench`, { recursive: true });
const objects = { elf: [], native: [] };
for (const [name, more] of Object.entries(files)) {
  const object = (kind) => {
    objects[kind].push(`${dist}bench/${name}.${kind}.o`);
    return ['-c', name, '-o', objects[kind].at(-1)];
  };
  run('clang', ['--target=aarch64-linux-gnu', '-ffreestanding', ...options, ...more, ...object('elf')]);
  run('xcrun', ['clang', ...options, ...more, ...object('native')]);
}
run('clang', ['--target=aarch64-linux-gnu', '-static', '-nostdlib', '-fuse-ld=lld', '-Wl,-e,0,--image-base=0x400000',
  ...objects.elf, '-o', `${dist}bench/programs.elf`]);
run('xcrun', ['clang', '-O2', 'native.c', ...objects.native, '-o', `${dist}bench/native`]);

const chosen = Object.entries(programs).filter(([name]) => !positionals.length || positionals.includes(name));
const rounds = Number(values.rounds);
const elf = readFileSync(`${dist}bench/programs.elf`);
const modules = Object.fromEntries(moduleFiles.map((name) => [name, new WebAssembly.Module(readFileSync(dist + name))]));
const best = (times) => Math.min(...times);
const ms = (us) => (us / 1000).toFixed(us < 10_000 ? 2 : 1);

console.log('| Program | Native | Translated | Slower | First round | Modules | Compiling |' + (values.interpreter ? ' Interpreter |' : ''));
console.log('|---|---|---|---|---|---|---|' + (values.interpreter ? '---|' : ''));
const chrome = values.chrome ? await (await import('../test/translate/chrome.mjs')).openChrome() : undefined;
const all = [];
for (const [name, size] of chosen) {
  const [result, ...native] = run(`${dist}bench/native`, [name, String(size), String(rounds)]).trim().split(' ');
  const how = { name, size, rounds, countSteps: values.steps, withInterpreter: values.interpreter };
  const inside = await (chrome ? chrome.run('bench/worker.mjs', how) : measure(modules, elf, how));
  if (inside.result !== result) throw new Error(`${name} calculated ${inside.result}, and should have ${result}`);
  const nativeBest = best(native.map(Number));
  const { times, totals, interpreter, steps } = inside;
  const slower = best(times) / nativeBest;
  all.push(slower);
  console.log(`| ${name} | ${ms(nativeBest)} ms | ${ms(best(times))} ms | ${slower.toFixed(1)} | ${ms(times[0])} ms | ` +
    `${totals.modules}, ${(totals.bytes / 1024).toFixed(0)} KB | ${totals.ms.toFixed(1)} ms |` +
    (interpreter ? ` ${(interpreter / nativeBest).toFixed(0)} |` : ''));
  if (steps?.length) console.log(steps.join('\n'));
}
await chrome?.close();
console.log(`\nGeometric mean: ${Math.exp(all.reduce((sum, slower) => sum + Math.log(slower), 0) / all.length).toFixed(2)}`);
