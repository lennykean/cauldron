// node --test tools/test/limit.test.ts

import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { after, test } from 'node:test';
import { startLimited } from '../limit.ts';

const limit = path.join(import.meta.dirname, '../limit.ts');
const folder = mkdtempSync(path.join(tmpdir(), 'cauldron-limit-test-'));
after(() => rmSync(folder, { recursive: true, force: true }));

function isRunning(pid: number): boolean {
  if (process.platform === 'win32') return spawnSync('tasklist', ['/FI', `PID eq ${pid}`], { encoding: 'utf8' }).stdout.includes(` ${pid} `);
  // Slim images have no `ps`.
  const state = process.platform === 'linux'
    ? /^State:\s+(\S)/m.exec(existsSync(`/proc/${pid}/status`) ? readFileSync(`/proc/${pid}/status`, 'utf8') : '')?.[1]
    : spawnSync('ps', ['-o', 'state=', '-p', String(pid)], { encoding: 'utf8' }).stdout.trim();
  // Z: it has ended, and nobody has asked about it yet.
  return !!state && !state.startsWith('Z');
}

async function gone(pid: number): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (!isRunning(pid)) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.fail(`process ${pid} is still running`);
}

// These programs also end by themselves, in case that the limiter or a test fails.
const WAIT = 'setTimeout(() => {}, 30_000);';
/** Up to 2 GB. */
const LEAK = 'const all = []; setInterval(() => (all.length < 100 ? all.push(Buffer.alloc(20e6, 1)) : process.exit()), 20);';

/** A program that starts another one in a session of its own, says its number, and goes on. */
const withChild = (child: string, afterwards: string) => `
  const child = require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(child)}], { detached: true, stdio: 'ignore' });
  console.log(child.pid);
  child.unref();
  ${afterwards}`;

/** For one test. On a busy computer, everything takes much longer. */
const LIMIT = { timeout: 60_000 };

async function output(child: ReturnType<typeof spawn>): Promise<string> {
  let text = '';
  for await (const part of child.stdout!) text += part;
  return text;
}

test('passes on the output, the input and the exit code', async () => {
  const { child, ended } = startLimited('sh', ['-c', 'cat; exit 7'], { megabytes: 200 });
  child.stdin!.end('hello');
  assert.equal(await output(child), 'hello');
  const { status, reason } = await ended;
  assert.deepEqual([status, reason], [7, undefined]);
  const killed = startLimited('sh', ['-c', 'kill -TERM $$']);
  assert.equal((await killed.ended).status, 143);
  await assert.rejects(startLimited('no-such-program', []).ended, /ENOENT/);
});

test('ends a program whose child uses too much memory', LIMIT, async () => {
  const { child, ended } = startLimited(process.execPath, ['-e', withChild(LEAK, WAIT)], { megabytes: 500 });
  const pid = Number(await output(child));
  const { status, reason, peakMegabytes } = await ended;
  assert.deepEqual([status, reason], [137, 'memory']);
  assert.ok(peakMegabytes > 500 && peakMegabytes < 2500, `${peakMegabytes} MB`);
  await gone(pid);
});

test('ends a program after its time, with a child that left its group', LIMIT, async () => {
  const { child, ended } = startLimited(process.execPath, ['-e', withChild(WAIT, WAIT)], { seconds: 2 });
  const pid = Number(await output(child));
  assert.deepEqual([(await ended).status, (await ended).reason], [124, 'time']);
  await gone(pid);
});

test('leaves nothing behind when the program ends by itself', LIMIT, async () => {
  const { child, ended } = startLimited(process.execPath, ['-e', withChild(WAIT, 'setTimeout(() => {}, 1200)')]);
  const pid = Number(await output(child));
  assert.equal((await ended).status, 0);
  await gone(pid);
});

test('on the command line', LIMIT, () => {
  const run = (...args: string[]) => spawnSync(process.execPath, [limit, ...args], { encoding: 'utf8' });
  const plain = run('--memory=300', process.execPath, '-e', 'console.log(process.argv[1]); process.exit(3)', '--', '-x');
  assert.equal(plain.stdout, '-x\n');
  assert.equal(plain.status, 3);
  assert.match(plain.stderr, /^Memory: at most \d+ MB\. The limit is 300 MB\.$/m);
  const late = run('--time=1', 'sleep', '30');
  assert.equal(late.status, 124);
  assert.match(late.stderr, /Stopped after 1 seconds/);
  assert.notEqual(run('--memory=no', 'true').status, 0);
});

test('keeps the command status when the reader has already closed a pipe', LIMIT, () => {
  for (const code of [0, 37]) {
    for (const stream of ['stdout', 'stderr']) {
      // grep stops reading after the first line, before the limiter prints its peak.
      const redirect = stream === 'stderr' ? '2>&1 >/dev/null' : '';
      const output = stream === 'stderr' ? '>&2' : '';
      const command = `"$1" "$2" --memory=200 --time=10 sh -c 'echo ok ${output}; sleep 0.3; exit ${code}' ${redirect} | grep -q ok`;
      const result = spawnSync('bash', ['-o', 'pipefail', '-c', command, 'test', process.execPath, limit], { encoding: 'utf8' });
      assert.equal(result.status, code, `${stream}: ${result.stderr}`);
    }
  }
});

for (const signal of ['SIGTERM', 'SIGALRM', 'SIGKILL'] as const) {
  test(`${signal} to the limiter ends the program too, and its child`, LIMIT, async () => {
    // On a busy computer, a program can be faster than the limiter that watches over it.
    const program = `setTimeout(() => { ${withChild(WAIT, 'console.log(process.pid);')} }, 1000); ${WAIT}`;
    const limiter = spawn(process.execPath, [limit, process.execPath, '-e', program], { stdio: ['ignore', 'pipe', 'inherit'] });
    const lines = createInterface(limiter.stdout)[Symbol.asyncIterator]();
    const pids = [Number((await lines.next()).value), Number((await lines.next()).value)];
    await new Promise((resolve) => setTimeout(resolve, 1000));
    assert.ok(pids.every(isRunning));
    limiter.kill(signal);
    await Promise.all(pids.map(gone));
  });
}

test('a script can limit itself', LIMIT, () => {
  const script = path.join(folder, 'script.ts');
  const count = path.join(folder, 'count');
  writeFileSync(count, '');
  writeFileSync(script, `
    import { appendFileSync } from 'node:fs';
    import { limitThisScript } from ${JSON.stringify(limit)};
    limitThisScript({ megabytes: 300, seconds: 40 });
    appendFileSync(${JSON.stringify(count)}, 'x');
    console.log(process.argv.slice(2).join(' '));
    process.exit(5);`);
  const { status, stdout, stderr } = spawnSync(process.execPath, [script, 'a', 'b'], { encoding: 'utf8' });
  assert.deepEqual([status, stdout], [5, 'a b\n'], stderr);
  assert.equal(readFileSync(count, 'utf8'), 'x');
  assert.match(stderr, /The limit is 300 MB/);
});

test('waits for a place, and heavy programs leave some free', LIMIT, async () => {
  const main = mkdtempSync(path.join(folder, 'main-'));
  mkdirSync(path.join(main, '.cache'));
  writeFileSync(path.join(main, '.cache/places'), '2 1\n');
  const { CAULDRON_PLACE: _, ...environment } = process.env; // This test may have one itself.
  const started: string[] = [];
  const run = (name: string, seconds: number, code = `console.log(1); ${WAIT}`, megabytes = 900) => {
    const child = spawn(process.execPath, [limit, `--memory=${megabytes}`, `--time=${seconds}`, process.execPath, '-e', code], { env: { ...environment, CAULDRON_MAIN: main }, stdio: ['ignore', 'pipe', 'pipe'] });
    const starts = once(child.stdout!, 'data').then(() => started.push(name));
    return { child, starts, waits: once(child.stderr!, 'data') };
  };
  const long = run('long', 901);
  await long.starts;
  const large = run('large', 60, undefined, 5000);
  await large.waits;
  const short = run('short', 60, `require('node:child_process').execFileSync(process.execPath, [${JSON.stringify(limit)}, '--memory=900', '--time=9', process.execPath, '-e', '1']); console.log(1); ${WAIT}`);
  await short.starts;
  const secondShort = run('second short', 60);
  await secondShort.waits;
  assert.deepEqual(started, ['long', 'short']);
  short.child.kill('SIGKILL'); // Even then, the place is free again.
  await secondShort.starts;
  long.child.kill();
  await large.starts;
  assert.deepEqual(started, ['long', 'short', 'second short', 'large']);
  for (const { child } of [secondShort, large]) child.kill();
});
