// Fills the tables in README.md with the numbers in results/.
//   node scripts/tables.mjs
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { read, root } from './lib/loader.mjs';
import { load, median, ratio } from './lib/results.mjs';
import { PROGRAMS, manifestPath } from './lib/variants.mjs';

const TITLES = { arith: 'Arithmetic', matmul: 'Matrix', fib: 'Recursion', zlib: 'zlib', lua: 'Lua', sqlite: 'SQLite' };
const manifest = JSON.parse(readFileSync(manifestPath));
const table = (head, rows) => [head, head.map((_, i) => (i ? '---:' : '---')), ...rows]
  .map((cells) => `| ${cells.join(' | ')} |`).join('\n');
const times = (x) => `${x.toFixed(2)}×`;
const perProgram = (first, rows, cell) =>
  table([first, ...PROGRAMS.map((p) => TITLES[p])], Object.entries(rows).map(([variant, label]) =>
    [label, ...PROGRAMS.map((program) => cell(program, variant))]));
const time = (set, rows) => {
  const saved = load(set);
  return perProgram('Run time', rows, (program, variant) => times(ratio(saved, program, variant)));
};
const size = (rows) => perProgram('Size', rows, (program, variant) =>
  times(manifest[`${program}.${variant}`].bytes / read('build', 'programs', `${program}.wasm`).length));

const MAIN = { checkins: 'Check-ins everywhere', asyncify: 'Stack saving', both: 'Both', recommended: '**Recommended**' };
const tables = {
  'main-time': () => time('main', MAIN),
  'main-size': () => size(MAIN),
  placement: () => time('placement', {
    checkins: 'Every function and loop', nonleaf: 'Loops, and functions with calls', cycles: '**Loops and recursion**',
    'cycles-stride': 'The same, small loops only every 64 rounds', 'loops-only': 'Only loops',
    'entry-only': 'Only functions', shared: 'No checks, only shared memory',
  }),
  check: () => time('check', {
    cycles: '**One byte in the program\'s memory**', plain: '32 bits, plain read', word: '32 bits, atomic read',
    kernel: 'One byte in the kernel\'s memory', outline: 'Check in a shared function', 'no-hints': 'Without the branch hint',
  }),
  saving: () => time('saving', {
    cycles: 'No stack saving', recommended: '**At `fork`, our analysis**', 'fork-binaryen': 'At `fork`, Binaryen\'s analysis',
    'calls-typed': 'At every system call', 'anywhere-typed': 'Anywhere',
  }),
  idea: () => time('idea', {
    recommended: 'At `fork`, Asyncify', 'idea-fork': 'At `fork`, exceptions',
    'anywhere-typed': 'Anywhere, Asyncify', 'idea-anywhere': 'Anywhere, exceptions',
  }),
  latency: () => {
    const { results } = load('latency');
    const names = { 'check-ins everywhere': 'Every function and loop', 'loops, recursion': '**Loops and recursion**', 'only functions': 'Only functions' };
    const ms = (x) => (x < 0.01 ? '< 0.01' : x < 1 ? x.toFixed(2) : x.toFixed(0));
    const cell = ({ median: middle, p99 }) => `${ms(middle)} / ${ms(p99)}`;
    return table(['Median / 99th percentile, in ms', ...PROGRAMS.map((p) => TITLES[p])],
      Object.entries(names).map(([name, label]) => [label, ...PROGRAMS.map((p) => cell(results[name][p]))]));
  },
  'loader-time': () => table(['', 'Size', 'Check-ins', 'Stack saving at `fork`'],
    load('loader-time').results.map(({ program, bytesIn, checkins, stackSaving }) => [
      TITLES[program], `${(bytesIn / 1024).toFixed(0)} KiB`, `${checkins.toFixed(0)} ms`,
      stackSaving ? `${(stackSaving / 1000).toFixed(1)} s` : 'not needed'])),
  'fork-cost': () => {
    const { results } = load('fork-cost');
    const find = (spare, megabytes) => results.find((r) => !!r.spares === spare && r.megabytes === megabytes);
    const ms = (list) => { const m = median(list); return `${m.toFixed(m < 10 ? 1 : 0)} ms`; };
    return table(['Memory in use', 'Parent continues after', 'Child starts after', 'Child, without a spare worker'],
      [0, 16, 64, 256].map((megabytes) => [megabytes ? `${megabytes} MiB` : 'Under 1 MiB',
        ms(find(true, megabytes).parent), ms(find(true, megabytes).child), ms(find(false, megabytes).child)]));
  },
};

const path = join(root, 'README.md');
let text = readFileSync(path, 'utf8');
for (const [name, make] of Object.entries(tables)) {
  const [begin, end] = [`<!-- table: ${name} -->`, '<!-- end -->'];
  const from = text.indexOf(begin), to = text.indexOf(end, from);
  if (from < 0 || to < 0) throw new Error(`README.md has no place for the table ${name}`);
  text = `${text.slice(0, from)}${begin}\n${make()}\n${text.slice(to)}`;
}
writeFileSync(path, text);
console.log(`filled ${Object.keys(tables).length} tables`);
