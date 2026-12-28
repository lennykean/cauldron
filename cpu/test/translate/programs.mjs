// Runs random programs that a real CPU has run before, as translated code. At the end, all registers and all
// data have to be the same. The programs have loops, calls and all kinds of jumps, and some change their own code.
//   node cpu/test/translate/programs.mjs                  the 20,000 programs in programs.bin
//   node cpu/test/translate/programs.mjs --seconds=20     as many of them as possible in this time
//   node cpu/test/translate/programs.mjs --chrome         in Chrome
//   node cpu/test/translate/programs.mjs --only=1234      one program, with all details if it is wrong
//   node cpu/test/translate/programs.mjs --first=100000 --count=50000
//                                                         other ones. A Linux with an arm64 CPU runs them first:
//                                                         this PC, or the project's virtual machine
//   node cpu/test/translate/programs.mjs --record         writes programs.bin again, after a change of the generator
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { explain } from './explain.mjs';
import { Expected, Programs, runPrograms } from './program-runs.mjs';
import { files } from './trial.mjs';

const { values } = parseArgs({
  options: {
    seconds: { type: 'string' },
    only: { type: 'string' },
    chrome: { type: 'boolean' },
    first: { type: 'string', default: '0' },
    count: { type: 'string' },
    jobs: { type: 'string', default: '2' },
    record: { type: 'boolean' },
  },
});
const cpu = fileURLToPath(new URL('../..', import.meta.url));
const stored = fileURLToPath(new URL('./programs.bin', import.meta.url));

if (values.record) {
  writeFileSync(stored, onRealCpu(0, Number(values.count ?? 20_000), values.jobs));
  console.log(`Wrote ${stored}`);
  process.exit(0);
}

if (spawnSync(process.execPath, [join(cpu, 'test/build-trial.mjs')], { stdio: 'inherit' }).status) process.exit(1);
const only = values.only === undefined ? undefined : Number(values.only);
let path = stored;
if (values.count) {
  const folder = mkdtempSync(join(tmpdir(), 'programs-'));
  process.on('exit', () => rmSync(folder, { recursive: true }));
  path = join(folder, 'programs.bin');
  writeFileSync(path, onRealCpu(Number(values.first), Number(values.count), values.jobs));
}
const how = { seconds: values.seconds ? Number(values.seconds) : undefined, only };
const load = (name) => new WebAssembly.Module(readFileSync(join(cpu, 'dist/trial', name)));
const modules = Object.fromEntries(files.map((name) => [name, load(name)]));
const { text, isFine, differential, error, isSame, number } = await (values.chrome ? inChrome() : inNode());
console.log(text);
if (error && differential) explain(differential, error);
if (isSame) explainStep(number);
process.exitCode = isFine ? 0 : 1;

function inNode() {
  return runPrograms(modules, new Expected(numbers(readFileSync(path))), how);
}

/** The bytes of a `Buffer`, at the beginning of an `ArrayBuffer`. */
function numbers({ buffer, byteOffset, byteLength }) {
  return buffer.slice(byteOffset, byteOffset + byteLength);
}

/** The interpreter is only right as native code, so where does it do something else as wasm? */
function explainStep(number) {
  console.log(new Programs(modules).firstDifference(number, new Uint32Array(numbers(onRealCpu('trace', number)))));
}

async function inChrome() {
  const { openChrome } = await import('./chrome.mjs');
  const chrome = await openChrome({ records: dirname(path) });
  try {
    return await chrome.call('test/translate/program-runs.mjs', 'runInChrome', { ...how, url: `/records/${basename(path)}` });
  } finally {
    await chrome.close();
  }
}

/** Runs cpu/crates/arm64/examples/programs with these arguments, on a real CPU. Returns what it writes. */
function onRealCpu(...args) {
  const target = 'aarch64-unknown-linux-musl';
  const env = { ...process.env, CARGO_TARGET_AARCH64_UNKNOWN_LINUX_MUSL_LINKER: 'rust-lld' };
  const run = (command, args, options) => {
    const { status, stdout } = spawnSync(command, args, { stdio: ['pipe', 'pipe', 'inherit'], maxBuffer: 1 << 28, ...options });
    if (status !== 0) process.exit(1); // It has said why.
    return stdout;
  };
  run('cargo', ['build', '--release', '-q', '-j3', '-p', 'arm64', '--example', 'programs', '--target', target], { cwd: cpu, env });
  const program = join(cpu, 'target', target, 'release/examples/programs');
  if (process.platform === 'linux' && process.arch === 'arm64') return run(program, args.map(String));
  const mirror = process.env.CAULDRON_MIRROR ? `${process.env.CAULDRON_MIRROR}/library/` : '';
  return run('docker', ['run', '--rm', '-i', '--platform=linux/arm64', `--name=cauldron-programs-${process.pid}`, `${mirror}alpine`,
    // With a time limit in there too: Docker lets a container go on when this script is stopped.
    'sh', '-c', `cat > /programs && chmod +x /programs && timeout 1800 /programs ${args.join(' ')}`], { input: readFileSync(program) });
}
