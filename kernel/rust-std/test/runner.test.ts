// A program that run.mjs starts does the same as a program of this PC.
//   node --test kernel/rust-std/test/runner.test.ts
import assert from 'node:assert/strict';
import { type ChildProcessWithoutNullStreams, execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { type AddressInfo, createServer, type ListenOptions, type Server } from 'node:net';
import { constants, tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const tree = fileURLToPath(new URL('../../..', import.meta.url));
const target = 'kernel/build/rust-std-test';
const options = `build --quiet -j3 --bin runner --manifest-path kernel/rust-std/test/Cargo.toml --target-dir ${target}`;
execFileSync('sh', ['-c', `. tools/env.sh; cargo ${options} && kernel/rust-std/cargo.sh ${options}`], { cwd: tree, stdio: 'inherit' });

const here = [join(tree, target, 'debug/runner')];
const onWosix = ['node', '--', join(tree, 'kernel/rust-std/run.mjs'), join(tree, target, 'wasm32-wosix-linux-musl/debug/runner.wasm')];

interface Settings {
  env?: Record<string, string>;
  cwd?: string;
  input?: string;
}

/** A program that runs, and what it has written until now. */
class Running {
  readonly child: ChildProcessWithoutNullStreams;
  out = '';
  err = '';

  constructor([program, ...args]: string[], { env, cwd, input = '' }: Settings = {}) {
    this.child = spawn(program, args, { cwd, env: { ...process.env, ...env } });
    this.child.stdout.on('data', (data) => (this.out += data));
    this.child.stderr.on('data', (data) => (this.err += data));
    this.child.stdin.end(input);
  }

  async ended() {
    const [code, signal] = await once(this.child, 'close');
    return { code: code ?? 128 + constants.signals[signal as NodeJS.Signals], out: this.out, err: this.err };
  }
}

/** Does something with both, each time with an empty folder that has the same path. */
async function compare(run: (command: string[], folder: string) => Promise<unknown>): Promise<any> {
  const folder = join(realpathSync(tmpdir()), `rust-std-runner-${process.pid}`);
  const results = [];
  for (const command of [here, onWosix]) {
    mkdirSync(folder);
    try {
      results.push(await run(command, folder));
    } finally {
      rmSync(folder, { recursive: true });
    }
  }
  assert.deepEqual(results[1], results[0]);
  return results[1];
}

/** Everything below a folder: permissions and contents. */
const list = (folder: string): unknown[] => readdirSync(folder).sort().flatMap((name) => {
  const path = join(folder, name);
  const info = lstatSync(path);
  if (info.isDirectory()) return [[path], ...list(path)];
  if (info.isSymbolicLink()) return [[path, readlinkSync(path)]];
  return info.isFile() ? [[path, info.mode & 0o777, readFileSync(path, 'utf8')]] : [];
});

test('arguments, environment, input, both outputs and the exit code', async () => {
  // Node would take --env-file for itself.
  const args = ['show', '--env-file', 'no such file', '', 'ünïcödé "quoted"'];
  const result = await compare((command) => new Running([...command, ...args], { env: { NAME: 'a value', TZ: 'Asia/Tokyo' }, input: 'one\ntwo' }).ended());
  assert.equal(result.code, 7);
  assert.match(result.out, /Ok\("a value"\) Ok\("Asia\/Tokyo"\)\n"one\\ntwo"\n$/);
  assert.equal(result.err, 'an error\n');
});

test('files in a folder', async () => {
  const { code, files } = await compare(async (command, folder) => {
    writeFileSync(join(folder, 'same.txt'), 'the same');
    writeFileSync(join(folder, 'changed.txt'), 'before');
    const result = await new Running([...command, 'files'], { cwd: folder, env: { WOSIX_FOLDER: folder } }).ended();
    return { ...result, files: list(folder) };
  });
  assert.equal(code, 0);
  assert.equal(files.length, 7);
});

/** A server that says what it has got, after the other side has ended. */
async function answer(place: ListenOptions): Promise<Server> {
  const server = createServer({ allowHalfOpen: true }, (socket) => {
    let text = '';
    socket.on('data', (data) => (text += data));
    socket.on('end', () => socket.end(`you said ${text}`));
  });
  await once(server.listen(place), 'listening');
  return server;
}

test('servers of this PC', async (t) => {
  const far = await answer({ port: 0, host: '127.0.0.1' });
  t.after(() => far.close());
  const { port } = far.address() as AddressInfo;
  const { code, out } = await compare(async (command, folder) => {
    const near = await answer({ path: join(folder, 'socket') });
    const host = command === here ? '127.0.0.1' : 'host.docker.internal';
    const result = await new Running([...command, 'talk'], { cwd: folder, env: { WOSIX_FOLDER: folder, SERVER: `${host}:${port}` } }).ended();
    near.close();
    return result;
  });
  assert.equal(code, 0);
  assert.equal(out, 'you said near\nyou said far\n');
});

test('a signal', async () => {
  const { code } = await compare(async (command) => {
    const running = new Running([...command, 'wait']);
    while (!running.out.includes('it waits')) await once(running.child.stdout, 'data');
    running.child.kill('SIGTERM');
    return running.ended();
  });
  assert.equal(code, 128 + 15);
});

test('ends when nobody reads the output any more', async () => {
  const running = new Running([...onWosix, 'repeat']);
  while (!running.out.includes('again')) await once(running.child.stdout, 'data');
  running.child.stdout.destroy();
  assert.equal((await running.ended()).code, 128 + 13);
});
