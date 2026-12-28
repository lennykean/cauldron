// Runs the socket tests on our kernel as wasm programs, without the emulator, and compares what they
// print with real Linux.
//   node kernel/test/net/run.ts                 rig.c, world.c and all tests/guest/net-*.c
//   node kernel/test/net/run.ts tcp             the programs with "tcp" in their name
//   node kernel/test/net/run.ts tcp/backlog     and in those, the tests with "backlog" in their name
//
//   --from=FOLDER   takes the tests from there, and not from tests/guest
//   --record        runs the tests on Linux now, and does not use the stored output
//   --show          prints the whole output of our kernel
//   --trace         also shows the Linux calls that the programs make
//   --check         checks linux-calls.c and not the kernel: runs the tests on Linux through that file
//
// It builds what is missing: the kernel, the C library and the tests. What Linux printed is in
// tests/guest/expected, where `node tests/run.ts --record` stores it. For programs that have nothing
// there, or with --record, the tests run in the VM, compiled with musl for arm64. That output is kept
// in .cache/tests/net.
//
// In world.c, JavaScript is at the other end of the connections, so Linux has no answer. What it has
// to print is in world.txt.
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { difference } from '../../../tests/src/difference.ts';
import { build, hash } from '../../../tests/src/images.ts';
import { cacheFolder, tree } from '../../../tests/src/paths.ts';
import { mustRun } from '../../../tests/src/processes.ts';
import { limitThisScript } from '../../../tools/limit.ts';

limitThisScript({ megabytes: 4000, seconds: 900 });

/** A program that prints nothing for this long hangs. No test waits longer than five seconds. */
const SILENCE_SECONDS = 8;
/** After this many tests that hang, the rest of a program does not run. */
const MOST_HANGING = 4;
/** How much to show of what is different in one test: in all, and of one side at a time. */
const DIFFERENT_LINES = 24;
const LINES_OF_A_SIDE = 6;

const words = process.argv.slice(2);
const has = (option: string): boolean => words.includes(option);
const from = words.find((word) => word.startsWith('--from='))?.slice('--from='.length);
const filters = words.filter((word) => !word.startsWith('--'));

const kernelFolder = join(tree, 'kernel');
const rigFolder = join(kernelFolder, 'test/net');
const outFolder = join(kernelFolder, 'build/net');
/** The functions that take the place of those in musl. */
const calls = join(rigFolder, 'linux-calls.c');
/** This one runs together with world.ts. */
const worldTest = join(rigFolder, 'world.c');
const testsFolder = from ? resolve(from) : join(tree, 'tests/guest');
const linuxFolder = join(cacheFolder, 'net');
mkdirSync(outFolder, { recursive: true });
mkdirSync(linuxFolder, { recursive: true });

// The settings of tools/env.sh, for those who forgot them.
const settings = execFileSync('sh', ['-c', '. tools/env.sh; env -0'], { cwd: tree, encoding: 'utf8' });
for (const line of settings.split('\0').filter(Boolean)) {
  const equals = line.indexOf('=');
  process.env[line.slice(0, equals)] = line.slice(equals + 1);
}

const read = (path: string): string => readFileSync(path, 'utf8');
const changed = (path: string): number => (existsSync(path) ? statSync(path).mtimeMs : Infinity);

// --- What we need -----------------------------------------------------------------------------

/** Builds the kernel if its sources changed, and keeps the names of functions for stack traces. */
async function buildKernel(): Promise<void> {
  const wasm = join(kernelFolder, 'build/babayaga.wasm');
  const list = join(kernelFolder, 'build/target/wasm32-unknown-unknown/release/babayaga.d');
  const sources = existsSync(list) ? read(list).split(/(?<!\\)\s+/).slice(1).filter(Boolean) : [];
  sources.push(join(kernelFolder, 'build-kernel.sh'), join(kernelFolder, 'babayaga/src/program-memory.wat'));
  if (existsSync(wasm) && sources.length > 2 && sources.every((path) => changed(path) < changed(wasm))) return;
  console.error('Building the kernel');
  process.env.NAMES = '1';
  await mustRun('sh', [join(kernelFolder, 'build-kernel.sh')], { limitSeconds: 600 });
}

const dockerfile = read(join(tree, 'tests/guest/Dockerfile'));

/** The image with the compiler, which is the one of tests/run.ts. */
async function compilerImage(): Promise<string> {
  const reference = `cauldron-tests/guest-musl-arm64:${hash(dockerfile)}`;
  await build(reference, 'arm64', ['--target', 'musl-arm64', join(tree, 'tests/guest')]);
  return reference;
}

/** Headers such as <linux/netlink.h>, which are not part of a C library. */
async function linuxHeaders(): Promise<string> {
  const folder = join(cacheFolder, `linux-headers-${hash(dockerfile)}`);
  if (existsSync(folder)) return folder;
  const temporary = `${folder}.${process.pid}`;
  mkdirSync(temporary);
  const name = `cauldron-net-rig-headers-${process.pid}`;
  const archive = execFileSync('docker', ['run', '--rm', '--name', name, '--network', 'none', await compilerImage(),
    'tar', '-C', '/usr/include', '-c', 'linux', 'asm', 'asm-generic'], { maxBuffer: 1 << 26, timeout: 60_000 });
  execFileSync('tar', ['-C', temporary, '-x'], { input: archive, timeout: 60_000 });
  // What depends on the CPU. The general version fits wasm, where `long` has 32 bits.
  for (const header of readdirSync(join(temporary, 'asm-generic'))) {
    writeFileSync(join(temporary, 'asm', header), `#include <asm-generic/${header}>\n`);
  }
  if (existsSync(folder)) rmSync(temporary, { recursive: true });
  else renameSync(temporary, folder);
  return folder;
}

// --- Programs ----------------------------------------------------------------------------------

const flags = ['-std=gnu23', '-O2'];

/** A comment in the first lines of a program, such as `// flags: -lrt`. */
const setting = (source: string, name: string): string[] =>
  new RegExp(`^// ${name}: (.*)$`, 'm').exec(read(source).split('\n', 15).join('\n'))?.[1].trim().split(' ') ?? [];

/** Makes the linker use the functions of linux-calls.c. */
function linkerOptions(): string[] {
  const names = (kind: string): string[] => [...new Set(read(calls).match(new RegExp(`(?<=\\b__${kind}_)\\w+(?=\\()`, 'g')))];
  return [
    ...names('wrap').map((name) => `-Wl,--wrap=${name}`),
    // The linker for wasm does not look into libc.a for something that is only used as __real_NAME.
    ...names('real').map((name) => `-Wl,--undefined=${name}`),
  ];
}

/** Compiles a test for our kernel. */
async function compileForUs(source: string, sysroot: string, headers: string): Promise<string> {
  const wasm = join(outFolder, `${basename(source, '.c')}.wasm`);
  await mustRun(join(sysroot, 'bin/wosix-cc'), [
    ...flags, '-w', '--no-wasm-opt', '-include', join(rigFolder, 'layouts.h'), '-isystem', headers, '-I', testsFolder,
    source, calls, ...setting(source, 'flags'), ...linkerOptions(), '-o', wasm,
  ], { limitSeconds: 120, env: { ...process.env, WOSIX_STACK_SIZE: '1048576' } });
  const imports = WebAssembly.Module.imports(new WebAssembly.Module(readFileSync(wasm)));
  if (imports.some(({ name }) => name === 'fork')) {
    throw new Error('It uses a function of musl that can make any call, even `fork`. Add that function to linux-calls.c.');
  }
  return wasm;
}

/** What a program prints on Linux. With `check`, its calls go through linux-calls.c. */
async function askLinux(source: string, check = false): Promise<string> {
  if (source === worldTest) return read(join(rigFolder, 'world.txt'));
  const name = basename(source, '.c');
  const stored = join(testsFolder, 'expected', `${name}.txt`);
  if (existsSync(stored) && !has('--record') && !check) return read(stored);
  const headers = readdirSync(testsFolder).filter((file) => file.endsWith('.h')).sort();
  const texts = headers.map((header) => read(join(testsFolder, header)));
  const file = join(linuxFolder, `${name}-${hash(dockerfile, read(source), ...texts)}.txt`);
  if (existsSync(file) && !has('--record') && !check) return read(file);
  console.error(`Running ${name} on Linux`);
  // The VM does not see all folders of this PC, so the files go in through a pipe.
  const input = execFileSync('tar', ['-c', '-C', testsFolder, ...headers, '-C', rigFolder, basename(calls), '-C', dirname(source), `${name}.c`],
    { env: { ...process.env, COPYFILE_DISABLE: '1' } });
  const options = [...flags, '-pthread', '-static', '-o', name, `${name}.c`, ...(check ? [basename(calls), ...linkerOptions()] : []),
    '-lm', ...setting(source, 'flags')];
  const script = 'cd /t && tar -x && name=$0 && gcc "$@" && cd / && exec /t/$name < /dev/null';
  const output = await mustRun('docker', ['run', '--rm', '-i', '--name', `cauldron-net-rig-${name}-${process.pid}`,
    '--network', 'none', '--hostname', 'test', '--memory', '2g', '--cpus', '4', '--tmpfs', '/t:exec',
    await compilerImage(), 'sh', '-c', script, name, ...options], { input, limitSeconds: 180 });
  if (!output.endsWith('[end]\n')) throw new Error(`${name} did not get to its end on Linux:\n${output.slice(-2000)}`);
  if (!check) writeFileSync(file, output);
  return output;
}

// --- Running and comparing ------------------------------------------------------------------------

interface Ended {
  output: string;
  errors: string;
  /** Null if it had to be stopped. */
  code: number | null;
}

/** Runs a program in a new container, until it ends or hangs. */
function runInContainer(wasm: string, args: string[]): Promise<Ended> {
  const { promise, resolve } = Promise.withResolvers<Ended>();
  const world = basename(wasm, '.wasm') === basename(worldTest, '.c') ? './world.ts' : '';
  const child = spawn(process.execPath, ['--max-old-space-size=1000', join(rigFolder, 'container.ts'), wasm, ...args],
    { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, TRACE: has('--trace') ? '1' : '', WORLD: world } });
  const texts = { output: '', errors: '' };
  let timer: NodeJS.Timeout;
  const wait = (): void => {
    clearTimeout(timer);
    timer = setTimeout(() => child.kill('SIGKILL'), SILENCE_SECONDS * 1000);
  };
  wait();
  child.stdout.setEncoding('utf8').on('data', (text: string) => {
    texts.output += text;
    wait();
  });
  child.stderr.setEncoding('utf8').on('data', (text: string) => (texts.errors += text));
  child.on('close', (code) => {
    clearTimeout(timer);
    // The output comes from a terminal.
    resolve({ output: texts.output.replaceAll('\r\n', '\n'), errors: texts.errors, code });
  });
  return promise;
}

/** Splits an output into tests. Each begins with its name, as in `[backlog]`. */
function split(output: string): Map<string, string> {
  const tests = new Map<string, string>();
  for (const part of output.split(/^(?=\[\w+\]$)/m)) {
    const name = /^\[(\w+)\]/.exec(part)?.[1];
    if (name) tests.set(name, part.slice(name.length + 3));
  }
  return tests;
}

interface Test {
  output: string;
  /** Why the program did not get to the next test. */
  problem?: string;
}

const asTests = (output: string): Map<string, Test> => new Map([...split(output)].map(([name, output]) => [name, { output }]));

/** Runs tests. If one of them ends the program or hangs, the others run in a new container. */
async function runTests(wasm: string, names: string[]): Promise<{ tests: Map<string, Test>; errors: string }> {
  const tests = new Map<string, Test>();
  let hanging = 0;
  for (let left = names; ; ) {
    const { output, errors, code } = await runInContainer(wasm, left);
    const printed = split(output);
    if (printed.size === 0) throw new Error(`It ended with ${code} before its first test.\n${output}${errors}`);
    for (const [name, output] of printed) tests.set(name, { output });
    const last = [...printed.keys()].at(-1)!;
    if (last === 'end') {
      if (code === null) throw new Error('Its container cannot be removed.');
      // A program can break in another role. No test knows about that, if it was not expected.
      return { tests, errors };
    }
    const problem = `${code === null ? 'It hangs.' : `The program ended with ${code}.`}\n${errors}`.trimEnd();
    tests.set(last, { output: printed.get(last)!, problem });
    left = left.slice(left.indexOf(last) + 1);
    if (code === null) hanging++;
    if (left.length === 0 || hanging === MOST_HANGING) return { tests, errors: '' };
  }
}

const indent = (text: string): string => text.replace(/^/gm, '    ');

/** The first different lines of both sides. A line begins with "-" if only Linux has it. */
function firstDifferences(expected: string, actual: string): string | null {
  const lines = difference(expected, actual, Infinity)?.trimEnd().split('\n');
  if (!lines) return null;
  const shown: string[] = [];
  for (let start = 0; start < lines.length; ) {
    if (shown.length >= DIFFERENT_LINES) {
      shown.push(`  ... and ${lines.length - start} more lines`);
      break;
    }
    const side = lines[start][0];
    let end = start + 1;
    while (end < lines.length && lines[end][0] === side) end++;
    const left = end - start - LINES_OF_A_SIDE;
    shown.push(...lines.slice(start, left > 1 ? start + LINES_OF_A_SIDE : end));
    if (left > 1) shown.push(`${side} ... and ${left} more`);
    start = end;
  }
  return shown.join('\n');
}

/** Returns how many tests are right, and how many there are. */
async function compare(source: string, testFilters: string[], sysroot: string, headers: string): Promise<[number, number]> {
  const program = basename(source, '.c');
  const expected = split(await askLinux(source));
  expected.delete('end');
  const names = [...expected.keys()].filter((name) => !testFilters.length || testFilters.some((filter) => name.includes(filter)));
  const wasm = has('--check') ? undefined : await compileForUs(source, sysroot, headers);
  const start = performance.now();
  const { tests, errors } = wasm ? await runTests(wasm, names) : { tests: asTests(await askLinux(source, true)), errors: '' };
  const seconds = ((performance.now() - start) / 1000).toFixed(1);
  let right = 0;
  let missing = 0;
  for (const name of names) {
    const test = tests.get(name);
    if (!test) {
      missing++;
      continue;
    }
    if (has('--show') || has('--trace')) console.log(`[${name}]\n${test.output.trimEnd()}`);
    const different = firstDifferences(expected.get(name)!, test.output.replace(/^~.*\n/gm, ''));
    if (!different && !test.problem) {
      right++;
      continue;
    }
    console.log(`  ${program}/${name}`);
    if (test.problem) console.log(indent(test.problem));
    if (different) console.log(indent(different));
  }
  if (errors && right < names.length) console.log(errors.trimEnd());
  if (missing) console.log(`${program}: ${missing} tests did not run, because too many others hang`);
  console.log(`${program}: ${right} of ${names.length} tests are as ${source === worldTest ? 'expected' : 'on Linux'}, ${seconds} s`);
  return [right, names.length];
}

/** Some tests are for other programs than ours: `// only: glibc` or `// only: pair`. */
const isForUs = (source: string): boolean => {
  const only = setting(source, 'only');
  return only.length === 0 || only.some((variant) => 'arm64-musl'.includes(variant));
};

const sources = [
  join(rigFolder, 'rig.c'),
  ...(has('--check') ? [] : [worldTest]),
  ...readdirSync(testsFolder).filter((file) => /^net-.*\.c$/.test(file)).sort().map((file) => join(testsFolder, file)),
].filter(isForUs);
const total = [0, 0];
await buildKernel();
const sysroot = (await mustRun('sh', [join(kernelFolder, 'libc/sysroot.sh')], { limitSeconds: 600 })).trim();
const headers = await linuxHeaders();
for (const source of sources) {
  const chosen = filters.map((filter) => filter.split('/')).filter(([program]) => basename(source, '.c').includes(program));
  if (filters.length && !chosen.length) continue;
  const testFilters = chosen.some(([, test]) => !test) ? [] : chosen.map(([, test]) => test);
  try {
    const [right, count] = await compare(source, testFilters, sysroot, headers);
    total[0] += right;
    total[1] += count;
  } catch (error) {
    console.log(`${basename(source, '.c')}: ${(error as Error).message}`);
    total[1]++;
  }
}
console.log(`Together: ${total[0]} of ${total[1]}`);
process.exit(total[0] === total[1] && total[1] > 0 ? 0 : 1);
