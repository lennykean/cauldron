// Checks docs/linux-calls.md: calls every number of Linux on our kernel, and compares
// how that ends with what the document says.
//   node test/linux-calls.mjs [--update]
// `--update` changes the calls that are no longer missing from `later` to `works`.
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { runProgram } from './calls/host.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const path = fileURLToPath(new URL('../../docs/linux-calls.md', import.meta.url));
const document = readFileSync(path, 'utf8');
const rows = new Map();
for (const [, number, name, status, how] of document.matchAll(/^\| (\d+) \| (\w+) \| (\w+) \| ([^|]*?) \|/gm)) {
  rows.set(Number(number), { name, status, how: how.replaceAll('`', '') });
}
if (rows.size < 300) throw new Error(`Only ${rows.size} calls in ${path}`);

/** What the document says about numbers that no call has. */
function unused(number) {
  const isKnownToDocker = (number >= 244 && number <= 259) || (number >= 295 && number <= 423);
  return { name: 'nothing', status: 'refused', how: isKnownToDocker ? 'EPERM' : 'ENOSYS' };
}

/** Builds the program that makes the calls. The options are those of test/calls.mjs. */
function build() {
  const target = `${root}build/calls/probe.wasm`;
  mkdirSync(`${root}build/calls`, { recursive: true });
  execFileSync('clang', ['--target=wasm32', '-mbulk-memory', '-matomics', '-Wl,--import-memory', '-Wl,--shared-memory',
    '-Wl,--max-memory=67108864', '-Wl,--no-entry', '-Wl,--strip-all', '-Wl,--stack-first', '-Wl,-z,stack-size=131072',
    '-O1', '-std=c23', '-nostdlib', '-ffreestanding', '-fno-builtin', '-Wall', '-Wextra', '-Werror',
    '-Wno-pointer-to-int-cast', '-Wno-int-to-pointer-cast', '-Wno-unused-value',
    `${root}programs/calls/probe.c`, '-o', target], { stdio: 'inherit' });
  return new Uint8Array(readFileSync(target));
}

const { output, status } = await runProgram({ files: { '/bin/probe': build() }, args: ['/bin/probe'], timeout: 300_000 });
if (status !== 0) throw new Error(`The program that makes the calls ended with ${status}: ${output.slice(-500)}`);
const results = new Map();
for (const line of output.split(/\r?\n/)) {
  const [, number, , result] = /^(\d+) (0|-1) (.*)$/.exec(line) ?? [];
  if (number) results.set(Number(number), [...(results.get(Number(number)) ?? []), result]);
}

const wrong = [];
const arrived = [];
let checked = 0;
for (const [number, found] of results) {
  const { name, status, how } = rows.get(number) ?? unused(number);
  const isMissing = found.every((result) => result === 'ENOSYS');
  const report = (expected) => wrong.push(`${number} ${name}: ${expected}, but it returns ${found.join(' and ')}`);
  if (status === 'emulator') continue;
  checked++;
  if (status === 'works' && isMissing) report('should work');
  if (status === 'later' && !isMissing) arrived.push(number);
  if ((status === 'refused' || status === 'differs') && !found.every((result) => result === how)) report(`should fail with ${how}`);
}
for (const [number, { name }] of rows) {
  if (number > 470) wrong.push(`${number} ${name}: nobody tries it`);
}

if (arrived.length && process.argv.includes('--update')) {
  const isArrived = new Set(arrived);
  writeFileSync(path, document.replace(/^\| (\d+) \| (\w+) \| later \|/gm, (row, number, name) =>
    isArrived.has(Number(number)) ? `| ${number} | ${name} | works |` : row));
  console.log(`${arrived.length} calls are no longer missing: ${arrived.join(' ')}`);
} else if (arrived.length) {
  console.log(`These are there now, so run this with --update: ${arrived.join(' ')}`);
}
for (const problem of wrong) console.log(problem);
const later = [...rows.values()].filter(({ status }) => status === 'later').length - (process.argv.includes('--update') ? arrived.length : 0);
console.log(`${checked} calls checked, ${wrong.length} wrong, ${later} still missing.`);
process.exit(wrong.length ? 1 : 0);
