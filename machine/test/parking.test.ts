// Threads that wait for long give their workers back, and go on as if nothing had happened. See parking.rs.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { imagesFolder } from '../cli/images.ts';
import type { PoolCounts } from '../src/pool.ts';
import { Sandbox, until } from './sandbox.ts';

const folder = imagesFolder() ?? '';
const skip = !existsSync(join(folder, 'python.tar')) && 'needs the image of Python';

/** With `sleeps`, their processes also give up their memories, see asleep.ts. */
async function start(context: TestContext, sleeps: boolean, losesSleepers = false): Promise<Sandbox> {
  const read = async (path: string) => new Uint8Array(await readFile(join(folder, path.replace('rootfs/', ''))));
  const pool = { spareSpaces: 0, ...(sleeps && { sleepAfter: 30, longestRest: 30 }) };
  const sandbox = await Sandbox.start(read, { stats: true, patience: 20, pool, losesSleepers });
  context.after(() => sandbox.stop());
  return sandbox;
}

/** Waits until no thread has a worker, and no process a memory if they sleep. */
async function rest(sandbox: Sandbox, sleeps: boolean): Promise<void> {
  await until(async () => (await count(sandbox)).working === 0, 'some threads keep their workers', SECONDS);
  if (sleeps) await until(async () => isAsleep((await sandbox.machine.statistics()).pool), 'some processes do not sleep', SECONDS);
}

const isAsleep = ({ asleep, spaces, idleSpaces }: PoolCounts): boolean => asleep > 0 && asleep === spaces - idleSpaces;

/** On a busy PC, Python needs a while. */
const SECONDS = 60;

/** How many threads there are, and how many of them have a worker. */
async function count({ machine }: Sandbox): Promise<{ asleep: number; working: number }> {
  const { kernel: { asleep }, pool: { workers, idleWorkers } } = await machine.statistics();
  return { asleep, working: workers - idleWorkers };
}

/** Prints a line whenever one of its threads was woken in a different way. */
const WAITING = `
import os, queue, select, signal, socket, subprocess, sys, threading, time
def say(*what): print(*what, flush=True)
jobs, gate, lock = queue.Queue(), threading.Event(), threading.Lock()
def work():
    while (job := jobs.get()) is not None: say('job', job)
workers = [threading.Thread(target=work) for _ in range(4)]
def wait():
    gate.wait()
    say('gate')
def need():
    with lock: say('lock')
ours, theirs = socket.socketpair()
def poll():
    poller = select.epoll()
    poller.register(ours, select.EPOLLIN)
    while poller.poll():
        if not (data := ours.recv(100)): break
        say('socket', data.decode())
def nap():
    started = time.monotonic()
    time.sleep(1.2)
    say('nap', time.monotonic() - started >= 1.2)
def expire():
    started = time.monotonic()
    say('timeout', threading.Event().wait(1.1), time.monotonic() - started >= 1.1)
lock.acquire()
others = [threading.Thread(target=what) for what in (wait, need, poll, nap, expire)]
for thread in workers + others: thread.start()
signal.signal(signal.SIGUSR1, lambda *_: say('signal'))
child = subprocess.Popen(['cat'], stdin=subprocess.PIPE)
say('ready')
def lines():
    poller, rest = select.epoll(), b''
    poller.register(0, select.EPOLLIN)
    while True:
        poller.poll()
        *whole, rest = (rest + os.read(0, 1000)).split(b'\\n')
        yield from whole
# A thread that waits in \`read\` keeps its worker, because another one could close the file.
for line in lines():
    match line.decode().split():
        case ['job', what]: jobs.put(what)
        case ['gate']: gate.set()
        case ['lock']: lock.release()
        case ['socket', what]: theirs.send(what.encode())
        case ['child', what]: child.stdin.write((what + '\\n').encode()); child.stdin.flush()
        case ['exec']: os.execv('/bin/echo', ['echo', 'another program'])
        case ['end']: break
child.stdin.close()
say('child', child.wait())
theirs.close()
for _ in workers: jobs.put(None)
for thread in workers + others: thread.join()
say('end')
`;

for (const [sleeps, also] of [[false, ''], [true, ' and no memory']] as const) {
  test(`threads that wait have no workers${also}, and hear of everything`, { skip, timeout: 200_000 }, async (context) => {
    const sandbox = await start(context, sleeps);
    const container = await sandbox.container('python');
    const program = await container.start(['python3', '-c', WAITING], { input: true });
    await program.shows('timeout False True', SECONDS);
    const rests = () => rest(sandbox, sleeps);
    await rests();
    assert.ok((await count(sandbox)).asleep >= 8);
    for (const [question, answer] of [
      ['job 1', 'job 1'], ['job 2', 'job 2'], ['socket hello', 'socket hello'], ['child hi', 'hi'], ['gate', 'gate'], ['lock', 'lock'],
      ['socket again', 'socket again'],
    ]) {
      await program.type(`${question}\n`);
      await program.shows(`${answer}\n`, SECONDS);
      await rests();
    }
    await program.handle.signal(10); // SIGUSR1
    await program.shows('signal\n', SECONDS);
    await rests();
    await program.type('end\n');
    await program.shows('child 0\nend\n', SECONDS);
    assert.equal((await program.result()).code, 0);
    await until(async () => (await sandbox.machine.statistics()).pool.spaces === (await sandbox.machine.statistics()).pool.idleSpaces, 'a memory stays', SECONDS);
  });

  test(`a program ends, or becomes another one, while its threads have no workers${also}`, { skip, timeout: 200_000 }, async (context) => {
    const sandbox = await start(context, sleeps);
    const container = await sandbox.container('python');
    const first = await container.start(['python3', '-c', WAITING], { input: true });
    await first.shows('ready', SECONDS);
    await rest(sandbox, sleeps);
    await first.type('exec\n');
    await first.shows('another program', SECONDS);
    assert.equal((await first.result()).code, 0);
    const second = await container.start(['python3', '-c', WAITING], { input: true });
    await second.shows('ready', SECONDS);
    await rest(sandbox, sleeps);
    const before = (await sandbox.machine.statistics()).pool;
    await second.handle.signal(9);
    assert.equal((await second.result()).code, 137);
    const after = (await sandbox.machine.statistics()).pool;
    assert.equal(after.createdSpaces, before.createdSpaces, 'killing a resting program must not allocate new memories');
    assert.equal(after.startedThreads, before.startedThreads, 'killing a resting program must not wake threads onto workers');
  });

  test(`a pause and a saved machine have threads without workers${also}`, { skip, timeout: 200_000 }, async (context) => {
    const sandbox = await start(context, sleeps);
    const { machine } = sandbox;
    const container = await sandbox.container('python');
    const program = await container.start(['python3', '-c', WAITING], { input: true });
    await program.shows('timeout False True', SECONDS);
    await rest(sandbox, sleeps);
    await machine.pause(container.spec.id);
    await program.type('job early\n');
    await machine.unpause(container.spec.id);
    await program.shows('job early\n', SECONDS);
    await rest(sandbox, sleeps);
    const { id: moment } = await machine.save();
    await program.type('job later\n');
    await program.shows('job later\n', SECONDS);
    await rest(sandbox, sleeps);
    await machine.restore(moment);
    await program.type('gate\njob again\n');
    await program.shows('gate\n', SECONDS);
    await program.type('lock\nend\n');
    await program.shows('end\n', SECONDS);
  });
}

/** Its child ends at once, and leaves another one behind, which waits. */
const ORPHAN = `
import os, sys
reads, writes = os.pipe()
if os.fork() == 0:
    if os.fork() == 0:
        os.write(1, b'waits\\n')
        while text := os.read(reads, 100): os.write(1, b'heard ' + text)
    os._exit(0)
os.wait()
for line in sys.stdin: os.write(writes, line.encode())
`;

test('a worker that keeps the memory of a parent that has ended gives its thread away soon', { skip, timeout: 200_000 }, async (context) => {
  const read = async (path: string) => new Uint8Array(await readFile(join(folder, path.replace('rootfs/', ''))));
  // Nobody would leave a worker for its own sake, and no memory waits for another program.
  const sandbox = await Sandbox.start(read, { stats: true, patience: 600_000, pool: { spareSpaces: 0, maxIdleSpaces: 0 } });
  context.after(() => sandbox.stop());
  const container = await sandbox.container('python');
  const program = await container.start(['python3', '-c', ORPHAN], { input: true });
  await program.shows('waits\n', SECONDS);
  await until(async () => (await count(sandbox)).working === 1, 'the worker stays', SECONDS);
  await program.type('something\n');
  await program.shows('heard something\n', SECONDS);
  await program.handle.signal(9);
  await program.result();
});

/** Gives most of its memory back, in both ways, but never rests for long. Its threads look for mistakes in what it keeps. */
const WASTEFUL = `
import hashlib, mmap, threading, time
kept = mmap.mmap(-1, 150 << 20, mmap.MAP_PRIVATE | mmap.MAP_ANONYMOUS)
for at in range(0, len(kept), 4096): kept[at:at + 8] = at.to_bytes(8, 'little')
kept.madvise(mmap.MADV_DONTNEED, 30 << 20, 120 << 20)
before = hashlib.sha256(kept).hexdigest()
turns = [0, 0]
def turn(number):
    while True:
        time.sleep(1.2 + number / 5)
        kept[number] = kept[number]
        turns[number] += 1
for number in range(2): threading.Thread(target=turn, args=(number,), daemon=True).start()
print('ready', flush=True)
longest, last, begin = 0, time.monotonic(), time.monotonic()
while time.monotonic() < begin + 16:
    time.sleep(1.1)
    longest, last = max(longest, time.monotonic() - last), time.monotonic()
print('same', hashlib.sha256(kept).hexdigest() == before, min(turns) > 5, 'longest', round(longest, 2), flush=True)
`;

test('a program that never rests gets a new memory if it has given much back', { skip, timeout: 200_000 }, async (context) => {
  const read = async (path: string) => new Uint8Array(await readFile(join(folder, path.replace('rootfs/', ''))));
  const pool = { spareSpaces: 0, sleepAfter: 600_000, wasteInterval: 1000 };
  const sandbox = await Sandbox.start(read, { stats: true, patience: 600_000, pool, checkMoments: true });
  context.after(() => sandbox.stop());
  const container = await sandbox.container('python');
  const program = await container.start(['python3', '-c', WASTEFUL]);
  await program.shows('ready', SECONDS);
  const sleeps = async () => (await sandbox.machine.statistics()).pool.sleeps;
  await until(async () => (await sleeps()) === 1, 'it keeps its memory', SECONDS);
  await program.shows('same True True', SECONDS);
  assert.equal((await program.result()).code, 0);
  assert.equal(await sleeps(), 1, 'the new memory has no empty pages');
});

/** Never rests itself, because it looks for its child all the time. */
const PARENT = `
import subprocess, time
child = subprocess.Popen(['cat'], stdin=subprocess.PIPE)
print('ready', flush=True)
while not open('/tmp/go').read(): time.sleep(0.01)
child.stdin.write(b'hello')
child.stdin.close()
while child.poll() is None: time.sleep(0.01)
print('child', child.returncode, flush=True)
`;

test('a program whose memory does not come back ends as if somebody had killed it, and its log says why', { skip, timeout: 200_000 }, async (context) => {
  const sandbox = await start(context, true, true);
  const container = await sandbox.container('python');
  // One of its threads has a timer, so nobody has to wake it.
  const program = await container.start(['python3', '-c', WAITING], { input: true });
  await program.shows('did not get its memory back', SECONDS);
  assert.equal((await program.result()).code, 137);
  // All others go on, and this container can start something again.
  const next = await container.start(['echo', 'here']);
  await next.shows('here', SECONDS);
  assert.equal((await next.result()).code, 0);
});

test('a parent hears that a child did not get its memory back', { skip, timeout: 200_000 }, async (context) => {
  const sandbox = await start(context, true, true);
  const container = await sandbox.container('python');
  const program = await container.start(['sh', '-c', ': > /tmp/go; exec python3 -c "$0"', PARENT]);
  await program.shows('ready', SECONDS);
  await until(async () => (await sandbox.machine.statistics()).pool.asleep === 1, 'the child does not sleep', SECONDS);
  const other = await container.start(['sh', '-c', 'echo go > /tmp/go']);
  await other.result();
  await program.shows('child -9', SECONDS);
  assert.equal((await program.result()).code, 0);
});
