// Runs the programs of programs/calls on our kernel and on real Linux, and
// compares what they print. They make Linux's calls directly.
//   node test/calls.mjs [--arm64] [--disk] [--show] [--linux] [name[,argument...]...]
// Our kernel gets them as wasm, which is quick to build. With `--arm64` it is the same
// file that runs on Linux, in the emulator, which cpu/build.mjs has to build first.
// A program that only works there has a line that begins with `// arm64 only:`.
// They work in a `tmpfs`. With `--disk`, it is a folder on top of Alpine's image, on both
// sides. Not every program is made for that.
// `--show` prints the output of our kernel, and `--linux` only that of Linux. That is
// only made again if the program changed. It comes from a container in the project's
// own VM.
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { imagesFolder } from '../../machine/cli/images.ts';
import { startWithDisk } from './calls/disk.mjs';
import { runProgram } from './calls/host.mjs';

const root = fileURLToPath(new URL('..', import.meta.url)).replace(/\/$/, '');
const sources = `${root}/programs/calls`;
const out = `${root}/build/calls`;
const IMAGE = '127.0.0.1:5001/library/alpine';
/** For one program, here and in the VM, where many others may be at work. */
const TIMEOUT = 60_000;
const TIMEOUT_ON_LINUX = 240_000;
/** Several worktrees use the same VM, so the names of containers say whose they are. */
const OWNER = basename(dirname(root));

const options = process.argv.slice(2).filter((text) => text.startsWith('--'));
const chosen = process.argv.slice(2).filter((text) => !text.startsWith('--'));
const onDisk = options.includes('--disk');
mkdirSync(out, { recursive: true });
const headers = readdirSync(sources).filter((name) => name.endsWith('.h')).map((name) => `${sources}/${name}`);

function isNewer(target, ...from) {
  return existsSync(target) && from.every((path) => statSync(path).mtimeMs < statSync(target).mtimeMs);
}

/** Builds a program twice. Returns the paths of the wasm file and of the one for arm64. */
function build(name) {
  const source = `${sources}/${name}.c`;
  const common = ['-O1', '-std=c23', '-nostdlib', '-ffreestanding', '-fno-builtin', '-Wall', '-Wextra', '-Werror',
    '-Wno-pointer-to-int-cast', '-Wno-int-to-pointer-cast', '-Wno-unused-value', source];
  const wasm = `${out}/${name}.wasm`;
  const arm64 = `${out}/${name}.arm64`;
  if (!isNewer(arm64, source, ...headers)) {
    execFileSync('clang', ['--target=wasm32', '-mbulk-memory', '-matomics', '-Wl,--import-memory', '-Wl,--shared-memory',
      '-Wl,--max-memory=67108864', '-Wl,--table-base=3', '-Wl,--no-entry', '-Wl,--strip-all', '-Wl,--stack-first', '-Wl,-z,stack-size=131072', ...common, '-o', wasm], { stdio: 'inherit' });
    execFileSync('clang', ['--target=aarch64-linux-gnu', '-static', '-fno-stack-protector', '-fuse-ld=lld', ...common, '-o', arm64],
      { stdio: 'inherit' });
  }
  return { wasm, arm64 };
}

/** What real Linux prints. The first line of a program can add options for `docker run`. */
function runOnLinux(name, arm64, args) {
  const program = readFileSync(arm64);
  const source = readFileSync(`${sources}/${name}.c`, 'utf8');
  const [, extra = ''] = /^\/\/ docker: (.*)$/m.exec(source) ?? [];
  const place = onDisk ? [] : ['--tmpfs', '/t:size=16m,mode=755'];
  const key = createHash('sha256').update(program).update(JSON.stringify([args, extra, ...(onDisk ? ['disk'] : [])])).digest('hex').slice(0, 16);
  const saved = `${out}/${name}.${key}.linux`;
  if (existsSync(saved)) return readFileSync(saved, 'utf8');
  const container = `cauldron-${OWNER}-${name}-${process.pid}`;
  // The program is process 1, as on our kernel. So nothing inside the container can
  // end it. The limit for the CPU is for the case that this script is gone. A program
  // that shows its limits must not see it.
  const limit = /rlimit/.test(source) ? [] : ['--ulimit', `cpu=${TIMEOUT_ON_LINUX / 1000}`];
  const { stdout, stderr, status } = spawnSync('docker', ['run', '--rm', '-i', '--name', container,
    ...limit, ...place, '-w', '/t',
    ...extra.split(' ').filter(Boolean), IMAGE,
    'sh', '-c', `cat > /bin/${name} && chmod 755 /bin/${name} && exec "$@" < /dev/null`, 'sh', `/bin/${name}`, ...args],
  { input: program, encoding: 'utf8', timeout: TIMEOUT_ON_LINUX, killSignal: 'SIGKILL', maxBuffer: 1 << 28 });
  // Half a result must not become what everything is compared with.
  if (status === null || status === 125 || status === 137) {
    // This only ends the client. The container goes on without it.
    if (status === null) spawnSync('docker', ['rm', '-f', container]);
    throw new Error(`${name} did not end on Linux (${status}): ${stderr.slice(-300) || stdout.slice(-300)}`);
  }
  const text = `${stdout}${stderr}[status ${status}]\n`;
  writeFileSync(saved, text);
  return text;
}

/**
 * `linux_1.call` never makes a call again after a signal handler with SA_RESTART. The emulator
 * does that for its programs, and the functions of `wosix_1` do it for wasm programs. So this
 * only concerns programs like these, which use `linux_1.call` as wasm.
 */
const needsEmulator = (name) => /^\/\/ arm64 only: /m.test(readFileSync(`${sources}/${name}.c`, 'utf8'));

async function runHere(name, program, args) {
  const file = new Uint8Array(readFileSync(program));
  const { output, status } = await runProgram({
    files: { [`/bin/${name}`]: file, ...(onDisk ? { '/t': { mode: 0o755 } } : {}) },
    args: [`/bin/${name}`, ...args],
    timeout: TIMEOUT,
    mounts: onDisk ? [] : [{ type: 'tmpfs', target: '/t', mode: 0o755, size: 16 << 20 }],
    ...disk,
  });
  const code = typeof status === 'number' ? (status & 0x7f ? 128 + (status & 0x7f) : status >> 8) : status;
  return `${output.replaceAll('\r\n', '\n')}[status ${code}]\n`;
}

/** Shows the first differences with some lines before them. */
function compare(name, linux, here) {
  if (linux === here) return true;
  writeFileSync(`${out}/${name}.expected`, linux);
  writeFileSync(`${out}/${name}.actual`, here);
  const { stdout } = spawnSync('diff', ['-U', '3', `${out}/${name}.expected`, `${out}/${name}.actual`], { encoding: 'utf8' });
  console.log(stdout.split('\n').slice(2, 80).join('\n'));
  return false;
}

/** Only for linux-calls.mjs. It also makes the calls that are still missing. */
const NOT_COMPARED = ['probe'];
const all = readdirSync(sources).filter((file) => file.endsWith('.c')).map((file) => file.slice(0, -2));
const names = chosen.length ? chosen : all.filter((name) => !NOT_COMPARED.includes(name));
const disk = onDisk ? await startWithDisk(`${imagesFolder()}/alpine.tar`) : {};
let failed = 0;
for (const chosenName of names) {
  const [name, ...args] = chosenName.split(',');
  const { wasm, arm64 } = build(name);
  const programArgs = ['/t', ...args];
  const linux = runOnLinux(name, arm64, programArgs);
  if (options.includes('--linux')) {
    console.log(linux);
    continue;
  }
  const start = performance.now();
  const isEmulated = options.includes('--arm64') || needsEmulator(name);
  const here = await runHere(name, isEmulated ? arm64 : wasm, programArgs);
  if (options.includes('--show')) console.log(here);
  const same = compare(name, linux, here);
  if (!same) failed++;
  const how = isEmulated ? 'in the emulator' : 'as wasm';
  console.log(`${same ? 'same' : 'DIFFERENT'}: ${chosenName} ${how}, ${linux.split('\n').length - 1} lines, ${Math.round(performance.now() - start)} ms`);
}
process.exit(failed ? 1 : 0);
