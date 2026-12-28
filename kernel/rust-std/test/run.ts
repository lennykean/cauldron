// Runs the Rust programs in src/bin on our kernel, and compares what they print with
// real Linux, line by line.
//   node kernel/rust-std/test/run.ts            all of them
//   node kernel/rust-std/test/run.ts files      only those with "files" in their name
//   node kernel/rust-std/test/run.ts --show     also prints the output of our kernel
//
// It builds what is missing. What Linux printed is kept in .cache/tests/rust-std; the
// programs run in the VM for that, built for arm64 with the standard library of Rust.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import '../../test/node/browser.mjs';
import { difference } from '../../../tests/src/difference.ts';
import { hash } from '../../../tests/src/images.ts';
import { cacheFolder, tree } from '../../../tests/src/paths.ts';
import { limitThisScript } from '../../../tools/limit.ts';
import { Container } from '../../web/container.js';

limitThisScript({ megabytes: 4000, seconds: 900 });

interface Test {
  program: string;
  /** Command lines, for `launch` and for a real shell. */
  commands: string[];
  input?: string;
  /** For a program that Linux cannot run: what it has to print. */
  expected?: string;
  /** What to do when the program prints this. */
  answers?: Record<string, (container: InstanceType<typeof Container>) => void>;
}

const tests: Test[] = [
  {
    program: 'start',
    commands: ['/p/start one "two words" "" ünïcödé < /p/input', '/p/start < /dev/null'],
    input: 'first line\nsecond line\n\nand\nthe rest',
  },
  { program: 'files', commands: ['/p/files'] },
  { program: 'processes', commands: ['/p/processes'] },
  { program: 'sockets', commands: ['/p/sockets'] },
  {
    program: 'wosix',
    commands: ['/p/wosix'],
    answers: {
      'press a key': (container) => container.type('\x03'),
      'change the size': (container) => container.resize(50, 132),
    },
    expected: `processor: wasm32, process 2
this program: /p/wosix
processors: Ok(1)
a thread: operation not supported on this platform
another user: a process on wosix cannot start with another user, other groups, another root or \`pre_exec\`
pre_exec: a process on wosix cannot start with another user, other groups, another root or \`pre_exec\`
recursion: signal: 11 (SIGSEGV), None
locked twice: signal: 6 (SIGABRT), Some("assertion \`left == right\` failed: cannot recursively acquire mutex")
terminal: true (24, 80)
press a key
key: [3]
change the size
now: (50, 132)
[exit code 0]
`,
  },
  { program: 'fork', commands: ['/p/fork'], expected: 'before\nafter: true exit status: 4 [1, 2, 3]\n[exit code 0]\n' },
];
const environment = ['PATH=/usr/bin:/bin', 'HOME=/root', 'EMPTY=', 'REMOVED=yes', 'TEXT=wïth = and "quotes"'];

/** For one command line. A program that takes longer hangs. */
const LIMIT_SECONDS = 60;

const words = process.argv.slice(2);
const show = words.includes('--show');
const filters = words.filter((word) => !word.startsWith('--'));
const here = dirname(fileURLToPath(import.meta.url));
const linuxFolder = join(cacheFolder, 'rust-std');
mkdirSync(linuxFolder, { recursive: true });

/** Runs a program of this PC, and returns what it printed. */
function mustRun(command: string, args: string[], input?: Buffer): Buffer {
  const { status, stdout, stderr, error } = spawnSync(command, args, { input, maxBuffer: 1 << 28, timeout: 600_000, cwd: tree });
  if (status !== 0) throw new Error(`${command} ${args.join(' ')}: ${error?.message ?? status}\n${stderr}${stdout}`);
  return stdout;
}

const targetFolder = join(tree, 'kernel/build/rust-std-test');

/** Builds the programs, and returns the folder with them. */
function build(target: string): string {
  const cargo = target.includes('wosix') ? 'kernel/rust-std/cargo.sh' : 'cargo';
  mustRun('sh', ['-c', '. tools/env.sh; exec "$@"', 'sh', cargo, 'build', '--release', '--quiet', '-j3',
    '--manifest-path', 'kernel/rust-std/test/Cargo.toml', '--target', target, '--target-dir', targetFolder,
    '--config', 'target.aarch64-unknown-linux-musl.linker="rust-lld"']);
  return join(targetFolder, target, 'release');
}

function onLinux({ program, commands, input = '' }: Test, folder: string): string {
  const content = readFileSync(join(folder, program));
  // The VM does not see the folders of this PC, so the program goes in through a pipe.
  const script = `cat > /p/${program}; chmod 755 /p/${program}; printf %s "$1" > /p/input; shift; cd /
    ${commands.map((command) => `rm -rf /t/*; env -i "$@" timeout ${LIMIT_SECONDS} ${command} 2>&1; echo "[exit code $?]"`).join('\n')}`;
  const container = ['--network', 'none', '--memory', '1g', '--tmpfs', '/p:exec,mode=755', '--tmpfs', '/t:exec,mode=755',
    '127.0.0.1:5001/library/alpine', 'sh', '-c', script, 'sh', input, ...environment];
  const file = join(linuxFolder, `${program}-${hash(content.toString('base64'), JSON.stringify(container))}.txt`);
  if (existsSync(file)) return readFileSync(file, 'utf8');
  const output = mustRun('sh', ['-c', '. tools/env.sh; exec docker "$@"', 'docker', 'run', '--rm', '-i',
    '--name', `cauldron-rust-std-${program}-${process.pid}`, ...container], content).toString();
  writeFileSync(file, output);
  return output;
}

async function onWosix({ program, commands, input = '', answers = {}, expected }: Test, folder: string): Promise<string> {
  const content = readFileSync(join(folder, `${program}.wasm`));
  const hasFork = WebAssembly.Module.imports(new WebAssembly.Module(content)).some(({ name }) => name === 'fork');
  // It makes a program larger and slower, so it must not come with the standard library.
  if (hasFork !== (program === 'fork')) throw new Error(`${program} ${hasFork ? 'contains fork without using it' : 'has lost fork'}`);
  let output = '';
  const questions = Object.entries(answers);
  for (const command of commands) {
    const decoder = new TextDecoder();
    const onOutput = (bytes: Uint8Array) => {
      output += decoder.decode(bytes, { stream: true });
      if (questions.length && output.includes(questions[0][0])) questions.shift()![1](container);
    };
    const container = await Container.start({
      files: {
        '/bin/launch': new Uint8Array(readFileSync(join(tree, 'kernel/build/programs/launch.wasm'))),
        [`/p/${program}`]: new Uint8Array(content),
        '/p/input': { content: new TextEncoder().encode(input) },
        '/etc': {},
        '/root': {},
        '/t': {},
      },
      args: ['/bin/launch', '-c', command],
      env: environment,
      onOutput,
      onLog: (text: string) => console.error(`  ${text}`),
      onBroken: (stack: string) => expected ?? console.error(`  The program broke: ${stack}`),
    });
    let hangs = false;
    const timer = setTimeout(() => {
      hangs = true;
      container.kill(1, 9);
    }, LIMIT_SECONDS * 1000);
    const status = await container.ended;
    clearTimeout(timer);
    output += hangs ? `[still running after ${LIMIT_SECONDS} s]\n` : `[exit code ${status & 0x7f ? 128 + (status & 0x7f) : status >> 8}]\n`;
  }
  // The output came from a terminal.
  return output.replaceAll('\r\n', '\n');
}

mustRun('sh', ['-c', '[ -f kernel/build/babayaga.wasm ] || kernel/build-kernel.sh; [ -f kernel/build/programs/launch.wasm ] || kernel/build-programs.sh launch']);
const [linux, wosix] = [build('aarch64-unknown-linux-musl'), build('wasm32-wosix-linux-musl')];
let wrong = 0;
for (const test of tests) {
  if (filters.length && !filters.some((filter) => test.program.includes(filter))) continue;
  const expected = test.expected ?? onLinux(test, linux);
  const output = await onWosix(test, wosix);
  if (show) console.log(output);
  const different = difference(expected, output, 100);
  const lines = `${expected.split('\n').length} lines as ${test.expected ? 'expected' : 'on Linux'}`;
  console.log(different ? `${test.program}\n${different}` : `ok  ${test.program}: ${lines}`);
  if (different) wrong++;
}
process.exit(wrong ? 1 : 0);
