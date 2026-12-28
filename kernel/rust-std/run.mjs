// Runs a wasm program in a container of our kernel, in Node, as if it were a program of this PC.
// Cargo uses it for `run` and `test`.
//
//   node kernel/rust-std/run.mjs PROGRAM.wasm [ARGUMENT...]
//
// Input, output, the terminal, signals, the environment and the exit code are those of this PC.
// Its servers are at host.docker.internal. But the container has no files besides the program.
//
// With WOSIX_FOLDER=PATH, the program also has this folder, at the same place: a copy of its files,
// and connections to its Unix sockets. Files that are new or different in the end come back. What
// the program removes stays on this PC.
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { connect as connectSocket } from 'node:net';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readVolume } from '../../machine/cli/folders.ts';
import { connect, terminalSize } from '../../machine/cli/terminal.ts';
import { Machine } from '../../machine/src/machine.ts';
import { connectionOf } from '../../machine/src/way-out-node.ts';

const SIGPIPE = 13;
const here = dirname(fileURLToPath(import.meta.url));
const sysroot = process.env.WOSIX_SYSROOT ?? execFileSync(join(here, 'sysroot.sh'), { encoding: 'utf8' }).trim();
// A new worktree does not have the kernel yet. What the build says must not look like output of the program.
if (!existsSync(join(here, '../build/babayaga.wasm'))) execFileSync(join(here, '../build-kernel.sh'), { stdio: ['ignore', 2, 2] });

const [file, ...args] = process.argv.slice(2);
if (!file) throw new Error('Which program? node run.mjs PROGRAM.wasm [ARGUMENT...]');
const folder = process.env.WOSIX_FOLDER && realpathSync(process.env.WOSIX_FOLDER);
const isInFolder = (path) => Boolean(folder && path && `${path}/`.startsWith(`${folder}/`));

/** In raw mode, a new line does not go back to the first column by itself. */
const say = (text) => void process.stderr.write(`${text}\n`.replaceAll('\n', process.stdin.isRaw ? '\r\n' : '\n'));
const read = (path) => new Uint8Array(readFileSync(path));

/** Without the variables for places that the container does not have. */
function environment() {
  const { HOME, TMPDIR, PATH, PWD, OLDPWD, SHELL, ...variables } = process.env;
  if (isInFolder(TMPDIR)) variables.TMPDIR = TMPDIR;
  return Object.entries({ ...variables, PATH: '/bin', HOME: isInFolder(HOME) ? HOME : '/root' }).map((pair) => pair.join('='));
}

/** The Unix sockets in a folder, and in those below it. */
const socketsIn = (path) => readdirSync(path).flatMap((name) => {
  const info = lstatSync(join(path, name));
  if (info.isDirectory()) return socketsIn(join(path, name));
  return info.isSocket() ? [join(path, name)] : [];
});

/** Writes the files that are not as they were before the program ran. init.rs says how they arrive. */
async function bringBack(init, before) {
  await init.endInput();
  const parts = [];
  for (let output; (output = await init.output()); ) {
    if (output.stream === 'stdout') parts.push(output.data);
    else process.stderr.write(output.data);
  }
  const data = Buffer.concat(parts);
  const old = new Map(before);
  for (let at = 0; at < data.length; ) {
    const start = data.indexOf('\n', at) + 1;
    const [kind, ...numbers] = data.toString('latin1', at, start).split(' ');
    const [mode, pathLength, length] = numbers.map(Number);
    const path = data.toString('utf8', start, start + pathLength);
    at = start + pathLength + length;
    const content = data.subarray(start + pathLength, at);
    const known = old.get(path);
    if (kind === 'folder') {
      if (!known) mkdirSync(path, { recursive: true, mode });
    } else if (kind === 'symlink') {
      if (known?.target === content.toString()) continue;
      rmSync(path, { force: true });
      symlinkSync(content.toString(), path);
    } else {
      if (!known?.content || !content.equals(known.content)) writeFileSync(path, content);
      if (((known?.mode ?? 0) & 0o777) !== mode) chmodSync(path, mode);
    }
  }
}

const id = 'c'.repeat(64);
const path = `/bin/${basename(file, '.wasm')}`;
const isTerminal = Boolean(process.stdin.isTTY && process.stdout.isTTY);
const program = {
  args: [path, ...args],
  env: environment(),
  workingDir: isInFolder(process.cwd()) ? process.cwd() : '/',
  user: '',
  terminal: isTerminal ? terminalSize() : null,
  input: true,
};
const container = {
  id, image: '', hostname: 'wosix', domainname: '', mounts: [], ports: [], limits: {}, shmSize: 64 << 20, init: false,
  files: [
    { path: '/etc/hosts', text: '127.0.0.1\tlocalhost\n172.17.0.2\twosix\n' },
    { path: '/etc/resolv.conf', text: 'nameserver 127.0.0.11\noptions ndots:0\n' },
  ],
  networks: [{ network: 'bridge', address: '172.17.0.2', prefixLength: 16, gateway: '172.17.0.1', mac: '02:42:ac:11:00:02', names: ['wosix'] }],
  program: { args: ['/sbin/init', ...(folder ? [folder] : [])], env: [], workingDir: '/', user: '', terminal: null, input: true },
};

const machine = await Machine.start({
  onLog: say,
  onBroken: (stack) => say(`The program broke: ${stack}`),
  network: { rules: { allow: ['127.0.0.1'] } },
});
await machine.create(container);
const files = folder ? await readVolume(`${folder}:${folder}`) : [];
const zone = `/usr/share/zoneinfo/${process.env.TZ}`;
await machine.addFiles(id, [
  [path, { content: read(file), mode: 0o755 }],
  ['/sbin/init', { content: read(join(sysroot, 'bin/init.wasm')), mode: 0o755 }],
  ['/root', {}],
  ...(process.env.TZ && existsSync(zone) ? [[zone, { content: read(zone) }]] : []),
  ...files,
]);
for (const path of folder ? socketsIn(folder) : []) {
  await machine.openSocket(id, path, (connection) => {
    const outside = connectionOf(connectSocket({ path, allowHalfOpen: true }));
    // Each direction ends on its own.
    connection.readable.pipeTo(outside.writable).catch(() => {});
    outside.readable.pipeTo(connection.writable).catch(() => {});
  });
}
const init = await machine.start(container);
const running = await machine.exec(id, program);
// Nobody reads the output any more. The machine cannot tell this to a program, so this ends it.
for (const stream of [process.stdout, process.stderr]) stream.on('error', () => process.exit(128 + SIGPIPE));
await Promise.race([connect(running, { terminal: isTerminal, input: true }, () => process.exit(1)), machine.broken]);
const { code } = await running.exit();
if (folder) await bringBack(init, files);
await machine.stop();
// `exit` would throw away what a pipe has not taken yet.
await Promise.all([process.stdout, process.stderr].map((stream) => new Promise((resolve) => stream.write('', resolve))));
process.exit(code);
