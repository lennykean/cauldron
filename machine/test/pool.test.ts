// Which worker and which memory a program gets. The workers and the kernel are fakes.
import assert from 'node:assert/strict';
import { after, test, type TestContext } from 'node:test';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import type { Copied } from '../src/asleep.ts';
import { CodeLibrary } from '../src/code.ts';
import { FREE, HELD, type Kernel, PAGE, sizeFor, type Start } from '../src/kernel.ts';
import type { FromWorker, Memories, SetUp, ToWorker } from '../src/messages.ts';
import { NotLoaded, type Platform } from '../src/platform.ts';
import { Pool, type PoolOptions } from '../src/pool.ts';
import type { Asking } from '../src/refusals.ts';
import { pagesFor } from '../src/room.ts';

type StartMessage = Extract<ToWorker, { type: 'start' }>;

class FakeWorker {
  readonly number: number;
  readonly messages: ToWorker[] = [];
  isTerminated = false;
  /** The memories that it has, by the number of the space. */
  readonly memories = new Map<number, Memories>();
  answer!: (message: FromWorker) => void;
  /** Its error handler. */
  fail!: (error: Error) => void;

  constructor(number: number) {
    this.number = number;
  }

  receive(message: ToWorker): void {
    this.messages.push(message);
    for (const space of message.type === 'start' ? [message.space, message.parent] : message.type === 'copy' ? [message.space] : message.type === 'prepare' ? [message] : []) {
      if (space?.memories) this.memories.set(space.space, space.memories);
      if (space) assert.ok(this.memories.has(space.space), 'a worker does not know the memory that it has to use');
    }
  }

  get lastStart(): StartMessage {
    return this.messages.findLast((message) => message.type === 'start')!;
  }

  /** What the program that it started last can reach. */
  get reach(): Memories {
    return this.memories.get(this.lastStart.space.space)!;
  }

  flag(slot: number): number {
    return new Int32Array(this.reach.shared.buffer)[slot * 16];
  }
}

class Setting {
  readonly workers: FakeWorker[] = [];
  readonly failed: number[] = [];
  /** Those who were asked to give their workers back. */
  readonly asked: number[] = [];
  readonly askedPauses: { thread: number; pause: number }[] = [];
  readonly refused: [Asking, boolean][] = [];
  readonly reasons: string[] = [];
  readonly lost: string[] = [];
  /** Whether somebody has killed the process that wants to start a thread. */
  isEnding = false;
  readonly log: string[] = [];
  /** How many times the browser was asked to free memories. */
  collections = 0;
  readonly pool: Pool;
  threads!: Int32Array;
  #next = 1;

  /** Without spare spaces, so that the tests know which ones there are. */
  constructor(options: Partial<PoolOptions> = { spareSpaces: 0 }, canHave?: (bytes: number) => boolean) {
    const platform = {
      startWorker: () => {
        const worker = new FakeWorker(this.workers.length + 1);
        this.workers.push(worker);
        return {
          post: (message: ToWorker) => {
            if (message.type === 'set-up') this.threads = message.threads;
            worker.receive(message);
          },
          listen: (handler: (message: FromWorker) => void) => (worker.answer = handler),
          onError: (handler: (error: Error) => void) => (worker.fail = handler),
          close: () => {},
          terminate: () => (worker.isTerminated = true),
        };
      },
      freeMemories: () => this.collections++,
      canHave,
    } as unknown as Platform;
    const host = {
      start_failed: (thread: number) => this.failed.push(thread), is_ending: () => Number(this.isEnding),
      ask_to_leave: (thread: number, _pass: number, pause: number) => {
        this.asked.push(thread);
        this.askedPauses.push({ thread, pause });
      },
    };
    const kernel = { host } as unknown as Kernel;
    const setUp = { base: '', modules: { emulators: [{}] } } as unknown as SetUp;
    this.pool = new Pool(platform, kernel, setUp, {
      onNoRoom: (asking, isOver) => this.refused.push([asking, isOver]),
      onMessage: (message) => void this.log.push((message as { text: string }).text),
      onNotStarted: (_start, reason) => void this.reasons.push(reason),
      onLost: (_start, reason) => void this.lost.push(reason),
    }, options);
    // So that no test waits for its timers.
    after(() => this.pool.close());
  }

  /** Starts a thread, and returns the worker that got it. */
  start(kind: Start['kind'], memory: number, identity = 'sh', more: Partial<Start> = {}): { worker: FakeWorker; thread: number; space: number } {
    if (kind === 'thread') Atomics.add(this.threads, this.spaceOf(memory), 1); // The thread that starts it does this.
    const start = { kind, thread: this.#next++, memory, identity, machine: 183, container: 1, ...more } as Start;
    this.pool.start(start);
    const worker = this.workers.find(({ messages }) => messages.some((message) => message.type === 'start' && message.start === start))!;
    this.#spaces.set(memory, worker?.lastStart.space.space);
    return { worker, thread: start.thread, space: worker?.lastStart.space.space };
  }

  readonly #spaces = new Map<number, number>();

  spaceOf(memory: number): number {
    return this.#spaces.get(memory)!;
  }

  /** The program of a worker has ended. */
  end(
    { worker, space }: { worker: FakeWorker; space: number },
    { programs = [worker.lastStart.start.identity], then = FREE, used = 1000, isBroken = false } = {},
  ): void {
    Atomics.sub(this.threads, space, 1);
    worker.answer({ type: 'ended', then, programs, used, isBroken });
  }
}

/** A thread gives its worker back, and its process goes on resting. */
const rest = ({ worker }: { worker: FakeWorker }) => worker.answer({ type: 'ended', then: HELD, programs: [], used: 0, isBroken: false });

const soon = () => new Promise((resolve) => setTimeout(resolve, 60));

test('a program gets the place where it ran before', () => {
  const setting = new Setting();
  const sh = setting.start('program', 1, 'sh');
  const ls = setting.start('program', 2, 'ls');
  assert.notEqual(sh.worker, ls.worker);
  setting.end(sh);
  setting.end(ls);
  const again = setting.start('program', 3, 'sh');
  assert.equal(again.worker, sh.worker);
  assert.equal(again.space, sh.space);
  assert.equal(setting.start('program', 4, 'ls').worker, ls.worker);
  // There is no place for `cat`, so it gets a new one instead of that of others.
  assert.ok(![sh.worker, ls.worker].includes(setting.start('program', 5, 'cat').worker));
});

test('a fork gets a memory of its own, and a place where its program ran', () => {
  const setting = new Setting();
  const other = setting.start('program', 9, 'sh');
  const parent = setting.start('program', 1, 'sh');
  setting.end(other);
  const child = setting.start('fork', 2, 'sh', { parent: 1 });
  assert.equal(child.worker, other.worker);
  assert.equal(child.worker.lastStart.parent!.space, parent.space);
  // After `execve` it is the place of another program too.
  setting.end(child, { programs: ['ls', 'sh'] });
  setting.start('program', 3, 'ls');
  assert.equal(setting.workers.filter(({ messages }) => messages.length > 1).length, 2);
});

test('nothing goes from one container to another', async () => {
  const setting = new Setting({ spareSpaces: 1 });
  const first = setting.start('program', 1, 'sh', { container: 1 });
  const sibling = setting.start('program', 2, 'sh', { container: 1 });
  assert.equal(sibling.worker.reach.shared, first.worker.reach.shared);
  assert.equal(sibling.worker.reach.code, first.worker.reach.code);
  setting.end(first);
  setting.end(sibling);
  const other = setting.start('program', 3, 'sh', { container: 2 });
  await soon();
  const second = setting.start('program', 4, 'sh', { container: 2 });
  for (const { worker } of [other, second]) {
    assert.ok(![first.worker, sibling.worker].includes(worker));
    assert.notEqual(worker.reach.shared, first.worker.reach.shared);
    assert.notEqual(worker.reach.code, first.worker.reach.code);
  }
  assert.equal(second.worker.reach.shared, other.worker.reach.shared);
  // The next container with this number is another one.
  setting.pool.release(1);
  setting.pool.remove(1);
  assert.ok(first.worker.isTerminated && sibling.worker.isTerminated);
  const next = setting.start('program', 5, 'sh', { container: 1 });
  assert.notEqual(next.worker.reach.shared, first.worker.reach.shared);
  assert.notEqual(next.worker.reach.code, first.worker.reach.code);
});

test('a container that has stopped has no memories, but keeps its translated code', async () => {
  const setting = new Setting();
  setting.pool.expect(1);
  await soon();
  assert.equal(setting.pool.count().idleSpaces, 0, 'no spare spaces in this test');
  const program = setting.start('program', 1);
  const child = setting.start('fork', 2, 'sh', { parent: 1 });
  const { shared, code } = program.worker.reach;
  setting.end(child);
  // The kernel says that the container has ended before the last worker is done.
  setting.pool.release(1);
  assert.ok(!child.worker.isTerminated);
  setting.end(program);
  assert.ok(child.worker.isTerminated && program.worker.isTerminated);
  assert.equal(setting.pool.count().spaces, 0);
  const again = setting.start('program', 3);
  assert.notEqual(again.worker.reach.shared, shared);
  assert.equal(again.worker.reach.code, code);
});

/** From now on, time only goes on when somebody calls the function that this returns. */
function stopClock(context: TestContext): (ms: number) => void {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  let now = 0;
  context.mock.method(performance, 'now', () => now);
  return (ms) => {
    for (let left = ms; left > 0; left -= 100) {
      now += 100;
      context.mock.timers.tick(100);
    }
  };
}

test('what nobody uses for a while goes, and comes back with the next program', (context) => {
  const wait = stopClock(context);
  const setting = new Setting({ spareSpaces: 1, idleTime: 10_000 });
  const running = setting.start('program', 1, 'sh');
  const thread = setting.start('thread', 1);
  const ended = setting.start('program', 2, 'ls');
  setting.end(ended);
  wait(5000);
  setting.end(thread);
  wait(4000);
  assert.ok(!ended.worker.isTerminated);
  assert.equal(setting.pool.count().idleSpaces, 1, 'the one of `ls` is also the one in reserve');
  wait(2000);
  assert.ok(ended.worker.isTerminated && !thread.worker.isTerminated);
  assert.equal(setting.pool.count().idleSpaces, 0, 'nothing has started for a while');
  wait(5000);
  assert.ok(thread.worker.isTerminated && !running.worker.isTerminated);
  assert.equal(setting.pool.count().idleWorkers, 2, 'those without a memory stay ready');
  setting.start('program', 3, 'ls');
  wait(100);
  assert.equal(setting.pool.count().idleSpaces, 1);
});

test('after a large build, the translated code of a container begins anew', (context) => {
  const wait = stopClock(context);
  const setting = new Setting({ spareSpaces: 0, idleTime: 10_000, maxIdleCodeBytes: 5 << 20 });
  const compiler = setting.start('program', 1, 'cc');
  const code = new CodeLibrary(compiler.worker.reach.code as SharedArrayBuffer);
  code.add(1n, new Uint8Array(100), [4]);
  const before = setting.pool.count();
  setting.end(compiler);
  wait(20_000);
  assert.ok(setting.start('program', 2, 'ls').worker.reach.code === code.buffer, 'a little stays');
  code.add(2n, new Uint8Array(6 << 20), [4]);
  wait(9000);
  assert.ok(setting.start('program', 3, 'ls').worker.reach.code === code.buffer, 'a program has started not long ago');
  const server = setting.start('program', 4, 'java');
  server.worker.answer({ type: 'added', container: 1, module: {} as WebAssembly.Module });
  wait(25_000);
  assert.ok(setting.start('program', 5, 'ls').worker.reach.code === code.buffer, 'a server has made something new not long ago');
  wait(35_000);
  assert.ok(setting.start('program', 6, 'ls').worker.reach.code !== code.buffer);
  assert.equal(setting.pool.count().modules, before.modules + 1, 'the statistics still count it');
});

test('a container that translates nothing new for long forgets its code', (context) => {
  const wait = stopClock(context);
  const setting = new Setting({ spareSpaces: 0, idleTime: 10_000, keepCode: 60_000 });
  const server = setting.start('program', 1, 'nginx');
  const code = new CodeLibrary(server.worker.reach.code as SharedArrayBuffer);
  code.add(1n, new Uint8Array(100), [4]);
  wait(70_000);
  assert.ok(setting.start('program', 2, 'ls').worker.reach.code === code.buffer, 'a little stays');
  code.add(2n, new Uint8Array(2 << 20), [4]);
  server.worker.answer({ type: 'added', container: 1, module: {} as WebAssembly.Module });
  wait(50_000);
  // One of the many that start again and again, and bring nothing new.
  assert.ok(setting.start('program', 3, 'ls').worker.reach.code === code.buffer, 'there was something new not long ago');
  assert.equal(setting.pool.count().heldModules, 1);
  wait(11_000);
  assert.ok(setting.start('program', 4, 'ls').worker.reach.code !== code.buffer);
  assert.equal(setting.pool.count().heldModules, 0);
});

/** Everything about a process is in one page of its memory, and it has no files. */
const COPIED: Copied = {
  image: { size: 256 << 20, parts: Uint32Array.of(65_536, 4), contents: new SharedArrayBuffer(4) }, files: [], used: 20 << 20,
};

/** Lets a process rest until the pool asks for a copy, and answers. Returns the worker that has copied it. */
async function letSleep(setting: Setting, wait: (time: number) => void, time = 1300): Promise<FakeWorker> {
  wait(time);
  const copier = setting.workers.findLast(({ messages }) => messages.at(-1)?.type === 'copy')!;
  copier.answer({ type: 'copied', copied: COPIED });
  await new Promise((resolve) => setImmediate(resolve));
  return copier;
}

test('a process that rests for long gives up its memory, and has another one before it goes on', async (context) => {
  const wait = stopClock(context);
  const setting = new Setting({ spareSpaces: 0, sleepAfter: 1000 });
  const server = setting.start('program', 1);
  const thread = setting.start('thread', 1);
  const before = server.worker.reach.memory;
  rest(server);
  wait(5000);
  assert.ok(!setting.workers.some(({ messages }) => messages.at(-1)?.type === 'copy'), 'one thread still has a worker');
  rest(thread);
  await letSleep(setting, wait);
  assert.equal(setting.pool.count().asleep, 1);
  assert.equal(setting.pool.memoryOf(1), undefined);
  assert.equal(setting.pool.room().running, 2, 'there is always room to wake it');
  assert.deepEqual([...setting.pool.read(1, 65_536, 4)!], [0, 0, 0, 0]);
  const first = setting.start('saved', 1);
  assert.ok(first.worker.lastStart.rest);
  assert.notEqual(first.worker.reach.memory, before);
  // Its memory is not complete yet.
  const count = setting.workers.flatMap(({ messages }) => messages).length;
  setting.pool.start({ ...first.worker.lastStart.start, thread: 77 });
  assert.equal(setting.workers.flatMap(({ messages }) => messages).length, count);
  first.worker.answer({ type: 'awake' });
  const second = setting.workers.find(({ messages }) => messages.some((it) => it.type === 'start' && it.start.thread === 77))!;
  assert.equal(second.lastStart.rest, undefined);
  assert.equal(second.reach.memory, first.worker.reach.memory);
  assert.equal(setting.pool.count().asleep, 0);
});

test('a process that is woken while somebody copies it goes on in its memory', async (context) => {
  const wait = stopClock(context);
  const setting = new Setting({ spareSpaces: 0, sleepAfter: 1000 });
  const server = setting.start('program', 1);
  const { memory } = server.worker.reach;
  rest(server);
  wait(1300);
  const { start } = server.worker.lastStart;
  setting.pool.start({ ...start, kind: 'saved', thread: 78 });
  const starts = () => setting.workers.filter(({ messages }) => messages.some((it) => it.type === 'start' && it.start.thread === 78));
  assert.equal(starts().length, 0, 'the copy needs a place that the program uses at its end');
  await letSleep(setting, wait, 0);
  assert.equal(starts()[0].reach.memory, memory);
  assert.equal(setting.pool.count().asleep, 0);
});

test('one that only looks around for a moment now and then sleeps in between', async (context) => {
  const wait = stopClock(context);
  const setting = new Setting({ spareSpaces: 0, sleepAfter: 60_000 });
  // The threads of the first one work for longer each time.
  const [busy, quiet] = [setting.start('program', 1), setting.start('program', 2)];
  rest(busy);
  rest(quiet);
  const lookAround = (memory: number, time: number) => {
    const thread = setting.start('saved', memory);
    wait(time);
    rest(thread);
  };
  for (let round = 0; round < 2; round++) {
    lookAround(2, 1000);
    lookAround(1, 16_000);
    wait(8000);
    assert.ok(!setting.workers.some(({ messages }) => messages.at(-1)?.type === 'copy'), `in round ${round}`);
  }
  lookAround(2, 1000);
  await letSleep(setting, wait, 11_000);
  assert.deepEqual([setting.pool.count().asleep, setting.pool.memoryOf(2)], [1, undefined]);
  // After more than a short sleep, it does so again.
  wait(30_000);
  const awake = setting.start('saved', 2);
  awake.worker.answer({ type: 'awake' });
  wait(1000);
  rest(awake);
  await letSleep(setting, wait, 6000);
  assert.equal(setting.pool.memoryOf(2), undefined);
});

test('one that is woken again and again sleeps later', async (context) => {
  const wait = stopClock(context);
  const setting = new Setting({ spareSpaces: 0, sleepAfter: 1000, longestRest: 3000 });
  rest(setting.start('program', 1));
  for (const time of [1000, 2000, 3000, 3000]) {
    wait(time - 100);
    assert.equal(setting.pool.count().asleep, 0);
    await letSleep(setting, wait, 400);
    assert.equal(setting.pool.count().asleep, 1, `after ${time}`);
    const awake = setting.start('saved', 1);
    awake.worker.answer({ type: 'awake' });
    rest(awake);
  }
});

/** The browser gives no memory while this runs. */
async function withoutMemory(act: () => unknown): Promise<void> {
  const { Memory } = WebAssembly;
  WebAssembly.Memory = class {
    constructor() {
      throw new RangeError('could not allocate memory');
    }
  } as never;
  try {
    await act();
  } finally {
    WebAssembly.Memory = Memory;
  }
}

/** A process with two threads that sleeps, and what starts its threads again. */
async function sleeper(context: TestContext, options: Partial<PoolOptions> = {}) {
  const wait = stopClock(context);
  const setting = new Setting({ spareSpaces: 0, sleepAfter: 1000, ...options });
  const threads = [setting.start('program', 1), setting.start('thread', 1)];
  threads.forEach(rest);
  await letSleep(setting, wait);
  assert.equal(setting.pool.count().asleep, 1);
  const starts = threads.map(({ worker, thread }) => {
    const { start } = worker.messages.findLast((it) => it.type === 'start' && it.start.thread === thread) as StartMessage;
    return { ...start, kind: 'saved' as const };
  });
  const isRunning = (thread: number) => setting.workers.some((worker) =>
    !worker.isTerminated && worker.messages.at(-1)?.type === 'start' && worker.lastStart.start.thread === thread);
  return { setting, wait, starts, isRunning, space: threads[0].space };
}

test('a process that sleeps waits long for a memory, and then goes on', async (context) => {
  const { setting, wait, starts, isRunning } = await sleeper(context);
  await withoutMemory(() => {
    setting.pool.start(starts[0]);
    wait(50_000);
  });
  assert.deepEqual([setting.lost, setting.failed], [[], []]);
  wait(1000);
  assert.ok(isRunning(starts[0].thread));
});

test('a process without a memory to come back to ends as a whole, and says why', async (context) => {
  const { setting, wait, starts, space } = await sleeper(context);
  await withoutMemory(() => {
    setting.pool.start(starts[0]);
    wait(61_000);
    assert.equal(setting.lost.length, 1);
    assert.match(setting.lost[0], /the browser gives this tab no more memory/);
    // The kernel wakes the others now, so that they end too. They do not wait again.
    setting.pool.start(starts[1]);
  });
  assert.deepEqual(setting.failed, starts.map(({ thread }) => thread));
  assert.deepEqual([setting.lost.length, setting.reasons.length], [1, 0]);
  assert.deepEqual([setting.pool.count().spaces, setting.pool.count().asleep], [0, 0]);
  assert.equal(Atomics.load(setting.threads, space), 0);
});

test('a process that somebody kills while it waits for a memory does not wait any more', async (context) => {
  const { setting, wait, starts } = await sleeper(context);
  await withoutMemory(() => {
    for (const start of starts) setting.pool.start(start);
    wait(1000);
    assert.deepEqual(setting.failed, []);
    setting.isEnding = true;
    wait(1000);
  });
  assert.deepEqual([setting.failed.length, setting.lost.length, setting.pool.count().spaces], [2, 0, 0]);
});

test('a sleeping process that is already ending finishes without allocating a memory or a worker', async (context) => {
  const { setting, starts, space } = await sleeper(context);
  const { createdSpaces, createdWorkers } = setting.pool.count();
  setting.isEnding = true;
  for (const start of starts) setting.pool.start(start);
  assert.deepEqual(setting.failed, starts.map(({ thread }) => thread));
  assert.deepEqual(setting.lost, []);
  assert.equal(setting.pool.count().createdSpaces, createdSpaces, 'must not allocate a memory to wake an ending process');
  assert.equal(setting.pool.count().createdWorkers, createdWorkers, 'must not spawn a worker to wake an ending process');
  assert.deepEqual([setting.pool.count().spaces, setting.pool.count().asleep], [0, 0]);
  assert.equal(Atomics.load(setting.threads, space), 0);
});

test('a parked awake process that is already ending finishes without spawning a worker', () => {
  const setting = new Setting({ spareSpaces: 0, spareWorkers: 0 });
  const first = setting.start('program', 1, 'sleep');
  const second = setting.start('thread', 1, 'sleep');
  // Second thread parks while the first still runs; both belong to the same ending process.
  rest(second);
  const { createdWorkers } = setting.pool.count();
  setting.isEnding = true;
  setting.pool.start({ kind: 'saved', thread: second.thread, memory: 1, identity: 'sleep', machine: 183, container: 1 } as Start);
  assert.deepEqual(setting.failed, [second.thread]);
  assert.equal(setting.pool.count().createdWorkers, createdWorkers);
  // First thread is still running, so the space stays until it ends.
  assert.equal(setting.pool.count().spaces, 1);
  setting.end(first);
  // Dirty space was marked broken and discarded once the last running thread left.
  assert.equal(setting.pool.count().spaces, 0);
  assert.equal(Atomics.load(setting.threads, first.space), 0);
});

test('no thread runs in a memory that is not complete', async (context) => {
  const { setting, starts, isRunning, space } = await sleeper(context);
  for (const start of starts) setting.pool.start(start);
  const first = setting.workers.find((worker) => !worker.isTerminated && worker.messages.at(-1)?.type === 'start')!;
  assert.ok(!isRunning(starts[1].thread));
  first.answer({ type: 'lost', reason: 'EIO' });
  Atomics.sub(setting.threads, space, 1);
  first.answer({ type: 'ended', then: FREE, programs: [], used: 0, isBroken: true });
  assert.ok(!isRunning(starts[1].thread));
  assert.deepEqual([setting.lost, setting.failed], [['EIO'], [starts[1].thread]]);
  assert.equal(setting.pool.count().spaces, 0);
});

test('nobody sleeps whose memory another program would keep', async (context) => {
  const wait = stopClock(context);
  const setting = new Setting({ spareSpaces: 0, sleepAfter: 1000 });
  const parent = setting.start('program', 1);
  setting.start('fork', 2, undefined, { parent: 1 });
  rest(parent);
  wait(5000);
  assert.ok(!setting.workers.some(({ messages }) => messages.some(({ type }) => type === 'copy')));
});

test('workers that never finish after the end of a container are stopped', (context) => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  const setting = new Setting();
  const program = setting.start('program', 1);
  setting.pool.release(1);
  context.mock.timers.tick(4000);
  assert.ok(!program.worker.isTerminated);
  context.mock.timers.tick(2000);
  assert.ok(program.worker.isTerminated);
  assert.equal(setting.pool.count().spaces, 0);
  // This one has counted itself out, and then cleans up forever.
  const cleaner = setting.start('program', 2);
  Atomics.sub(setting.threads, cleaner.space, 1);
  // And of this one there is only the memory.
  const held = setting.start('program', 3);
  setting.end(held, { then: HELD });
  setting.pool.release(1);
  context.mock.timers.tick(6000);
  assert.ok(cleaner.worker.isTerminated && held.worker.isTerminated);
  assert.equal(setting.pool.count().spaces, 0);
});

test('a process keeps its memory when an old container is given up whose process had the same number', (context) => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  const setting = new Setting();
  const { worker } = setting.start('program', 1, 'sh', { container: 1 });
  setting.pool.release(1);
  // The kernel gives out the number again, although the worker is still busy.
  setting.start('program', 1, 'sh', { container: 2 });
  context.mock.timers.tick(10_000);
  assert.ok(worker.isTerminated);
  assert.ok(setting.pool.memoryOf(1));
  setting.start('fork', 2, 'sh', { container: 2, parent: 1 });
  assert.deepEqual(setting.failed, []);
});

test('flags get into the shared memory of the right container', () => {
  const setting = new Setting();
  // The kernel can set a flag before the thread has a worker, and clear it again.
  setting.pool.setFlag(2, 5, 1);
  setting.pool.setFlag(2, 6, 1);
  setting.pool.setFlag(2, 6, 0);
  const one = setting.start('program', 1, 'sh', { container: 1 });
  const two = setting.start('program', 2, 'sh', { container: 2 });
  assert.deepEqual([one.worker.flag(5), two.worker.flag(5), two.worker.flag(6)], [0, 1, 0]);
  setting.pool.setFlag(1, 7, 1);
  setting.pool.setFlag(2, 5, 0);
  assert.deepEqual([one.worker.flag(7), two.worker.flag(7), two.worker.flag(5)], [1, 0, 0]);
});

test('threads share the memory of their process', () => {
  const setting = new Setting();
  const main = setting.start('program', 1, 'node');
  const thread = setting.start('thread', 1, 'node');
  assert.notEqual(thread.worker, main.worker);
  assert.equal(thread.space, main.space);
  setting.end(main);
  const other = setting.start('program', 2, 'node');
  assert.notEqual(other.space, main.space, 'a thread still runs there');
  setting.end(thread);
  const next = setting.start('program', 3, 'node');
  assert.equal(next.worker, main.worker);
  assert.equal(setting.start('thread', 3, 'node').worker, thread.worker);
});

test('a memory is in use as long as a thread is about to start there', () => {
  const setting = new Setting();
  const main = setting.start('program', 1, 'node');
  Atomics.add(setting.threads, main.space, 1);
  setting.end(main);
  assert.notEqual(setting.start('program', 2, 'node').space, main.space);
  Atomics.sub(setting.threads, main.space, 1);
  assert.equal(setting.start('thread', 1, 'node').space, main.space);
});

test('nobody gets the memory of a worker that had to be stopped', async () => {
  const setting = new Setting();
  const first = setting.start('program', 1);
  setting.pool.stop(first.thread);
  assert.ok(first.worker.isTerminated);
  assert.notEqual(setting.start('program', 2).space, first.space);
  // With two threads, the memory goes when the other one has ended.
  const main = setting.start('program', 3);
  const thread = setting.start('thread', 3);
  setting.pool.stop(thread.thread);
  assert.ok(!main.worker.isTerminated);
  setting.end(main);
  assert.ok(main.worker.isTerminated);
  assert.equal(setting.pool.count().spaces, 1);
  // The same if it could not be cleared.
  const third = setting.start('program', 4);
  setting.end(third, { isBroken: true });
  assert.ok(third.worker.isTerminated);
  assert.equal(setting.pool.count().spaces, 1);
});

test('a number can belong to the next thread before the last worker with it is done', (context) => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  const setting = new Setting();
  // For the kernel, the first one is gone. Its worker still clears the memory before it says so.
  const first = setting.start('program', 1);
  const next = setting.start('program', 2, 'sh', { thread: first.thread });
  setting.end(first);
  setting.pool.stop(first.thread);
  assert.ok(next.worker.isTerminated);
  // The same if it takes so long that it is stopped, because its container has ended.
  const cleaner = setting.start('program', 3);
  const other = setting.start('program', 3, 'sh', { thread: cleaner.thread, container: 2 });
  Atomics.sub(setting.threads, cleaner.space, 1);
  setting.pool.release(1);
  context.mock.timers.tick(6000);
  assert.ok(cleaner.worker.isTerminated && !other.worker.isTerminated);
  assert.equal(setting.start('thread', 3, 'sh', { container: 2 }).space, other.space);
  setting.pool.stop(other.thread);
  assert.ok(other.worker.isTerminated);
});

test('a held thread keeps its memory', () => {
  const setting = new Setting();
  const program = setting.start('program', 1);
  setting.end(program, { then: HELD });
  assert.notEqual(setting.start('program', 2).space, program.space);
  const saved = setting.start('saved', 1);
  assert.equal(saved.space, program.space);
});

test('there is a clear error when no more processes fit', async () => {
  const setting = new Setting({ maxMemories: 5, spareSpaces: 0, patience: 0 });
  const programs = [1, 2, 3, 4].map((number) => setting.start('program', number));
  setting.start('program', 5);
  assert.equal(setting.failed.length, 1);
  assert.match(setting.log[0], /Cannot start another process: Cauldron is full: 4 programs run, and a browser has no room for more/);
  setting.end(programs[0]);
  assert.ok(setting.start('program', 6).worker);
  setting.end(programs[1]);
  // A program in wasm needs a small memory. The large one that is free has to go.
  assert.ok(setting.start('program', 7, 'calls', { machine: 0 }).worker);
  assert.ok(programs[1].worker.isTerminated);
});

test('a program waits a little for another one to end if there is no room', async () => {
  const setting = new Setting({ maxMemories: 3, spareSpaces: 0 });
  const programs = [1, 2].map((number) => setting.start('program', number));
  assert.equal(setting.start('program', 3).worker, undefined);
  setting.end(programs[0]);
  await soon();
  assert.equal(setting.pool.count().startedThreads, 3);
  assert.deepEqual([setting.failed, setting.log], [[], []]);
});

test('a container does not begin if it has no room, and idle memories count as room', async () => {
  const setting = new Setting({ maxMemories: 5, spareSpaces: 0, patience: 0, roomPatience: 0 });
  const programs = [1, 2].map((number) => setting.start('program', number));
  const { running, most, limit } = setting.pool.room();
  assert.deepEqual([running, most, limit], [3, 5, undefined]);
  await setting.pool.roomForContainer('web');
  setting.start('program', 3);
  await assert.rejects(setting.pool.roomForContainer('web'), { kind: 'failed', message: 'Cauldron is full: 3 programs run, and a browser has no room for more. Stop a container that you do not need.' });
  setting.end(programs[0]);
  assert.deepEqual([setting.pool.count().spaces, setting.pool.room().running], [3, 3]);
  await setting.pool.roomForContainer('web');
});

test('a container waits a little for another one to stop, and says so', { timeout: 10_000 }, async () => {
  const setting = new Setting({ maxMemories: 5, spareSpaces: 0 });
  const programs = [1, 2, 3].map((number) => setting.start('program', number));
  const hasRoom = setting.pool.roomForContainer('web');
  assert.deepEqual([...setting.pool.wantRoom], [['web', 'Cauldron is full, and waits for another container to stop']]);
  setting.end(programs[0]);
  await hasRoom;
  assert.equal(setting.pool.wantRoom.size, 0);
});

test('a tab that gets no more memory says so once, and starts no container until it gets some', async (context) => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  let now = performance.now();
  context.mock.method(performance, 'now', () => now);
  const setting = new Setting({ maxMemories: 100, spareSpaces: 0, patience: 0, roomPatience: 0 });
  await withoutMemory(async () => {
    setting.start('program', 1);
    assert.equal(setting.pool.room().isLost, undefined, 'at first it waits');
    for (; !setting.failed.length && now < 1e9; now += 1000) context.mock.timers.tick(1000);
    assert.match(setting.log[0], /the browser gives this tab no more memory$/m);
    assert.equal(setting.pool.room().isLost, true);
    await assert.rejects(setting.pool.roomForContainer('web'), { kind: 'failed', message: 'The browser gives this tab no more memory.' });
  });
  await setting.pool.roomForContainer('web');
  assert.equal(setting.pool.room().isLost, undefined);
});

test('idle memories make room for other containers', async () => {
  const setting = new Setting({ maxMemories: 6, spareSpaces: 2, patience: 0 });
  setting.pool.expect(1); // Two spaces and a shared memory.
  setting.pool.expect(2); // There is only room for one space here.
  assert.equal(setting.pool.count().spaces, 3);
  const programs = [1, 2, 3, 4, 5].map((number) => setting.start('program', number, 'sh', { container: 3 }));
  assert.deepEqual(setting.log, []);
  assert.ok(programs.every(({ worker }) => worker.reach.shared === programs[0].worker.reach.shared));
  assert.equal(setting.pool.count().spaces, 5);
  // The first container is a running one now, so it keeps its shared memory.
  setting.start('program', 6, 'sh', { container: 1 });
  assert.match(setting.log[0], /5 programs run/);
});

test('idle memories are only so large together, and those that were used last stay', async () => {
  const MB = 2 ** 20;
  const setting = new Setting({ spareSpaces: 0, maxIdleSize: 1100 * MB });
  const programs = ['a', 'b', 'c', 'd'].map((name, index) => setting.start('program', index + 1, name));
  // As a Go program leaves it.
  setting.pool.memoryOf(1)!.grow((700 * MB) / 65536);
  for (const program of [...programs].reverse()) setting.end(program);
  await soon();
  assert.equal(setting.pool.count().spaces, 3, 'together, they were 1212 MB large');
  assert.equal(setting.start('program', 5, 'a').space, programs[0].space);
  assert.notEqual(setting.start('program', 6, 'd').space, programs[3].space, 'the one that was used first is gone');
});

test('a large idle memory is only for the programs that it has had', () => {
  const setting = new Setting({ spareSpaces: 0 });
  const go = setting.start('program', 1, 'go');
  setting.pool.memoryOf(1)!.grow(8192);
  setting.end(go);
  assert.notEqual(setting.start('program', 2, 'sh').space, go.space);
  assert.equal(setting.start('program', 3, 'go').space, go.space);
});

test('all memories together have a limit, and those that are idle go first', async () => {
  const GB = 2 ** 30;
  const setting = new Setting({ spareSpaces: 0, memoryLimit: 4 * GB, patience: 0, browserPatience: 0 });
  const programs = [1, 2, 3, 4].map((number) => setting.start('program', number));
  const allowed = pagesFor(2 * GB);
  assert.equal(setting.threads.at(-3), allowed, 'the browser needs 1 GB itself');
  // Leaves half of what a fifth one needs.
  setting.pool.memoryOf(1)!.grow(allowed - 4.5 * pagesFor(sizeFor(0)));
  setting.end(programs[3]);
  await soon();
  assert.equal(setting.start('program', 5).space, programs[3].space);
  setting.pool.start({ kind: 'program', thread: 99, memory: 6, identity: 'sh', machine: 183, container: 1 } as Start);
  await soon();
  assert.deepEqual([setting.pool.count().spaces, setting.failed], [4, [99]]);
});

test('a container does not begin if the memories are too large for another program', async () => {
  const GB = 2 ** 30;
  const setting = new Setting({ spareSpaces: 0, memoryLimit: 4 * GB, patience: 0 });
  const programs = [1, 2, 3, 4].map((number) => setting.start('program', number));
  setting.pool.memoryOf(2)!.grow(pagesFor(2 * GB) - 4.5 * pagesFor(sizeFor(0)));
  assert.equal(setting.pool.room().limit, 2 * GB);
  assert.equal(setting.pool.reservedOf(1), 2 * GB - sizeFor(0) / 2 + PAGE, 'with the shared memory of the container');
  await assert.rejects(setting.pool.roomForContainer('web'), /Cauldron is full: 4 programs run/);
  setting.end(programs[0]);
  await setting.pool.roomForContainer('web');
});

test('who asks for memory in vain is named, and a container that never began too', async () => {
  const setting = new Setting({ spareSpaces: 0, maxMemories: 3, patience: 0 });
  const { worker } = setting.start('program', 1);
  worker.answer({ type: 'needs-memory', missing: 65536, isRefused: true });
  worker.answer({ type: 'no-memory', asked: 65536 });
  setting.start('program', 2);
  setting.pool.start({ kind: 'fork', thread: 99, memory: 3, parent: 2, identity: 'sh', machine: 183, container: 1 } as Start);
  setting.pool.start({ kind: 'program', thread: 98, memory: 4, identity: 'sh', machine: 183, container: 2 } as Start);
  assert.deepEqual(setting.refused, [
    [{ container: 1, what: 'program', memory: 1, asked: 0 }, false],
    [{ container: 1, what: 'program', memory: 1, asked: 65536 }, true],
    [{ container: 1, what: 'program', memory: 2, asked: 0 }, true],
    [{ container: 2, what: 'start', memory: 0, asked: 0 }, true],
  ]);
});

test('if the browser refuses what should be possible, the limit is lower for a while', async () => {
  const setting = new Setting({ spareSpaces: 0, memoryLimit: 7 * 2 ** 30 });
  const { worker } = setting.start('program', 1);
  setting.pool.memoryOf(1)!.grow(3 * 16384 - pagesFor(sizeFor(0)));
  assert.equal(setting.threads.at(-3), 4 * 16384);
  worker.answer({ type: 'needs-memory', missing: 65536, isRefused: false });
  assert.equal(setting.threads.at(-3), 4 * 16384);
  worker.answer({ type: 'needs-memory', missing: 65536, isRefused: true });
  const workers = 160 * setting.workers.length;
  assert.equal(setting.threads.at(-3), 2 * 16384 + 1 + workers, 'less than there is now, with the shared memory of the container and the workers');
});

/** A browser with so much memory. It remembers what it was asked for. */
class Browser {
  readonly asked: number[] = [];
  free: number;

  constructor(free: number) {
    this.free = free;
  }

  readonly canHave = (bytes: number): boolean => (this.asked.push(bytes), bytes <= this.free);
}
const GB = 2 ** 30;
const pages = (gb: number) => gb * 16384;

test('programs get only what the browser has, and it keeps something for itself', () => {
  const browser = new Browser(16 * GB);
  const setting = new Setting({ spareSpaces: 0, memoryLimit: 16 * GB }, browser.canHave);
  const { worker } = setting.start('program', 1);
  const [taken, allowed] = [() => setting.threads.at(-4)!, () => setting.threads.at(-3)!];
  assert.deepEqual(browser.asked, [], 'the limit has just been found, so there is no question');
  assert.ok(allowed() > 0 && allowed() <= pages(1), 'not all at once');
  assert.equal(setting.pool.room().limit, 13 * GB, 'that is what people see');

  setting.pool.memoryOf(1)!.grow(allowed() - taken());
  worker.answer({ type: 'needs-memory', missing: 65536, isRefused: false });
  assert.deepEqual(browser.asked, [1.5 * GB], 'the reserve is there already');
  assert.equal(allowed(), taken() + pages(1));

  setting.pool.memoryOf(1)!.grow(pages(1));
  browser.free = 0.8 * GB;
  worker.answer({ type: 'needs-memory', missing: 65536, isRefused: false });
  assert.equal(allowed(), taken() + pages(1 / 4), 'a part of it');
  setting.pool.memoryOf(1)!.grow(pages(1 / 4));
  browser.free = 0.7 * GB;
  worker.answer({ type: 'needs-memory', missing: 65536, isRefused: false });
  assert.equal(allowed(), taken(), 'what there is stays');
  assert.equal(setting.pool.room().limit, taken() * 65536);
  browser.asked.length = 0;
  worker.answer({ type: 'needs-memory', missing: 65536, isRefused: false });
  assert.deepEqual(browser.asked, [], 'a refusal takes time, so nobody asks again at once');
});

test('nobody asks the browser unless a program needs what the count does not have', async () => {
  const browser = new Browser(16 * GB);
  const setting = new Setting({ spareSpaces: 2, memoryLimit: 16 * GB }, browser.canHave);
  setting.pool.expect(1);
  const { worker } = setting.start('program', 1);
  await soon();
  worker.answer({ type: 'needs-memory', missing: 65536, isRefused: false });
  assert.deepEqual(browser.asked, [], 'there is room');
  setting.pool.memoryOf(1)!.grow(setting.threads.at(-3)! - setting.threads.at(-4)!);
  setting.pool.expect(1);
  await soon();
  setting.pool.room();
  assert.deepEqual(browser.asked, [], 'neither spare memories nor somebody who looks at the numbers are a reason');
  worker.answer({ type: 'needs-memory', missing: 65536, isRefused: false });
  assert.equal(browser.asked.length, 1);
});

test('who wants much more asks for all of that', () => {
  const browser = new Browser(16 * GB);
  const setting = new Setting({ spareSpaces: 0, memoryLimit: 16 * GB }, browser.canHave);
  const { worker } = setting.start('program', 1);
  worker.answer({ type: 'needs-memory', missing: 3 * GB, isRefused: false });
  assert.equal(browser.asked.at(-1), 3.5 * GB);
  assert.equal(setting.threads.at(-3), setting.threads.at(-4)! + pages(3));
});

test('when the browser refuses a memory, all idle ones go at once, and there are no spare ones for a while', async () => {
  const setting = new Setting({ spareSpaces: 2 });
  setting.pool.expect(1);
  assert.equal(setting.pool.count().idleSpaces, 2);
  const { worker } = setting.start('program', 1);
  worker.answer({ type: 'needs-memory', missing: 65536, isRefused: true });
  worker.answer({ type: 'needs-memory', missing: 65536, isRefused: true });
  await soon();
  assert.deepEqual([setting.pool.count().idleSpaces, setting.collections], [0, 1]);
  assert.equal(setting.threads.at(-2), 1, 'the workers that wait hear of it');
});

test('a memory that the browser cannot give yet comes later', async () => {
  const setting = new Setting();
  const { Memory } = WebAssembly;
  WebAssembly.Memory = class {
    constructor() {
      throw new RangeError('could not allocate memory');
    }
  } as never;
  try {
    assert.equal(setting.start('program', 1).worker, undefined);
  } finally {
    WebAssembly.Memory = Memory;
  }
  await soon();
  assert.equal(setting.pool.count().startedThreads, 1);
  assert.deepEqual([setting.failed, setting.log], [[], []]);
});

test('idle memories are limited in number and size', async () => {
  const setting = new Setting({ maxIdleSpaces: 5, maxIdleBytes: 1000, spareSpaces: 0, spareWorkers: 0 });
  const run = (count: number) => Array.from({ length: count }, (_, index) => setting.start('program', index + 1, `program ${index}`));
  for (const program of run(20)) setting.end(program, { used: 10 });
  await soon();
  let { spaces, workers } = setting.pool.count();
  assert.deepEqual([spaces, workers], [5, 5]);
  assert.equal(setting.workers.filter(({ isTerminated }) => !isTerminated).length, 5);
  for (const program of run(4)) setting.end(program, { used: 400 });
  await soon();
  ({ spaces, workers } = setting.pool.count());
  assert.deepEqual([spaces, workers], [2, 2]);
});

test('the browser is asked to free memories when many or all are gone', async () => {
  const setting = new Setting();
  const endLarge = (memory: number, megabytes: number) =>
    setting.end(setting.start('program', memory), { used: megabytes << 20, isBroken: true });
  setting.end(setting.start('program', 1));
  await soon();
  assert.equal(setting.collections, 0, 'nothing is gone');
  for (const memory of [2, 3]) endLarge(memory, 100);
  await soon();
  assert.equal(setting.pool.count().spaces, 0);
  assert.equal(setting.collections, 0, 'more could follow');
  endLarge(4, 100);
  await soon();
  assert.equal(setting.collections, 1, 'this was too much');
  endLarge(5, 1);
  await new Promise((resolve) => setTimeout(resolve, 600));
  assert.equal(setting.collections, 2, 'nothing followed');
});

test('a worker that knows a memory is stopped before it is given up', async () => {
  const setting = new Setting({ maxIdleSpaces: 1, spareSpaces: 0 });
  const parent = setting.start('program', 1);
  const child = setting.start('fork', 2, 'sh', { parent: 1 });
  const other = setting.start('program', 3, 'other');
  setting.end(parent);
  await new Promise((resolve) => setTimeout(resolve, 2));
  setting.end(other);
  await soon(); // The memory of `parent` is the oldest one, and goes.
  assert.ok(parent.worker.isTerminated);
  assert.ok(!other.worker.isTerminated);
  assert.ok(!child.worker.isTerminated, 'it still runs');
  assert.deepEqual(setting.asked, [child.thread], 'only the one that keeps the memory');
  setting.end(child);
  assert.ok(child.worker.isTerminated, 'it still had the memory of `parent`');
});

test('spare places have the size that the programs of their container need', async () => {
  const setting = new Setting({ spareSpaces: 1 });
  setting.start('program', 1, 'echo', { machine: 0 });
  setting.start('program', 2, 'sh', { container: 2 });
  await soon();
  const spare = setting.workers.flatMap(({ messages, memories }) =>
    messages.filter((message) => message.type === 'prepare').map(({ space }) => memories.get(space)!.memory.buffer.byteLength));
  // By the size, the worker knows whether to create the emulator, which would make a small memory
  // large. All of it would have to be cleared after every program.
  assert.deepEqual(spare.sort((a, b) => a - b), [65_536, sizeFor(0)]);
  setting.pool.close();
});

test('spare places are prepared, and more when they were used', async () => {
  const setting = new Setting({ spareSpaces: 2, spareWorkers: 2 });
  assert.equal(setting.workers.length, 2, 'they know no container yet');
  setting.pool.expect(1);
  assert.equal(setting.workers.length, 2);
  assert.ok(setting.workers.every(({ messages }) => messages.at(-1)!.type === 'prepare'));
  const program = setting.start('program', 1);
  assert.ok(program.worker.messages.length === 3);
  await soon();
  const { idleSpaces, idleWorkers } = setting.pool.count();
  assert.deepEqual([idleSpaces, idleWorkers], [2, 4]);
  setting.pool.close();
  assert.ok(setting.workers.every(({ isTerminated }) => isTerminated));
});

test('the browser keeps the modules of a library while its container runs', () => {
  const setting = new Setting();
  const { worker } = setting.start('program', 1);
  const module = new WebAssembly.Module(Uint8Array.of(0, 0x61, 0x73, 0x6d, 1, 0, 0, 0));
  worker.answer({ type: 'added', container: 1, module });
  assert.equal(setting.pool.count().heldModules, 1);
  // A worker can only speak for its own container.
  worker.answer({ type: 'added', container: 2, module });
  assert.equal(setting.pool.count().heldModules, 1);
  setting.pool.release(1);
  assert.equal(setting.pool.count().heldModules, 0);
});

/** What a pool waits before it asks for a worker again. */
const later = () => new Promise((resolve) => setTimeout(resolve, 260));

test('a program gets another worker if the script of the first one does not arrive', async () => {
  const setting = new Setting();
  const { worker, space } = setting.start('program', 1);
  worker.fail(new NotLoaded('no server'));
  assert.ok(worker.isTerminated);
  assert.equal(Atomics.load(setting.threads, space), 0);
  await later();
  const next = setting.workers.find((other) => !other.isTerminated && other.messages.some(({ type }) => type === 'start'))!;
  assert.equal(next.lastStart.start.memory, 1);
  assert.equal(Atomics.load(setting.threads, next.lastStart.space.space), 1);
  setting.end({ worker: next, space: next.lastStart.space.space });
  assert.deepEqual([setting.failed, setting.log, setting.reasons], [[], [], []]);
});

test('a worker without room for its part gives the program back, and only that one ends', async () => {
  const setting = new Setting({ spareSpaces: 0 });
  const other = setting.start('program', 1);
  const program = setting.start('program', 2);
  program.worker.answer({ type: 'not-begun' });
  assert.ok(program.worker.isTerminated);
  await later();
  const next = setting.workers.find((worker) => !worker.isTerminated && worker.messages.some((message) => message.type === 'start' && message.start.memory === 2))!;
  next.answer({ type: 'no-room' });
  assert.equal(setting.reasons.length, 1);
  assert.match(setting.reasons[0], /^Cauldron is full: /);
  setting.end({ worker: next, space: next.lastStart.space.space });
  assert.equal(Atomics.load(setting.threads, other.space), 1);
});

test('a thread waits for a worker while its program goes on', async () => {
  const setting = new Setting();
  const program = setting.start('program', 1);
  const thread = setting.start('thread', 1);
  thread.worker.fail(new NotLoaded('no server'));
  assert.equal(Atomics.load(setting.threads, program.space), 2);
  await later();
  const next = setting.workers.find((other) => !other.isTerminated && other.messages.some((message) => message.type === 'start' && message.start.kind === 'thread'))!;
  assert.equal(next.lastStart.space.space, program.space);
  setting.end({ worker: next, space: program.space });
  assert.equal(Atomics.load(setting.threads, program.space), 1);
  setting.end(program);
  assert.deepEqual(setting.failed, []);
});

test('only the program ends if no script arrives', () => {
  const setting = new Setting({ spareSpaces: 0, patience: 0 });
  const other = setting.start('program', 1);
  const program = setting.start('program', 2, 'ls');
  program.worker.fail(new NotLoaded('no server'));
  assert.deepEqual(setting.failed, [program.thread]);
  assert.deepEqual(setting.reasons, ['no server']);
  assert.equal(Atomics.load(setting.threads, program.space), 0);
  assert.equal(Atomics.load(setting.threads, other.space), 1);
  assert.ok(!other.worker.isTerminated);
  // Its place is free for the next one.
  assert.equal(setting.start('program', 3, 'ls').space, program.space);
});

test('a worker that breaks later still ends the machine', () => {
  const setting = new Setting();
  setting.start('program', 1).worker.fail(new Error('oops'));
  assert.match(setting.log[0], /oops/);
  assert.deepEqual(setting.failed, []);
});

test('a loop of short programs next to many containers does not change which memories there are', async () => {
  const setting = new Setting({});
  for (let container = 1; container <= 12; container++) setting.start('program', container, 'server', { container });
  await soon();
  const run = async (memory: number) => {
    // The shell makes a child for `sleep`, and later another program runs next to it.
    const programs = [setting.start('program', memory, 'sleep', { container: 1 }), setting.start('program', memory + 1, 'date', { container: 1 })];
    await soon();
    for (const program of programs) setting.end(program);
    await soon();
  };
  for (let round = 0; round < 3; round++) await run(100 + 2 * round);
  const { createdSpaces } = setting.pool.count();
  for (let round = 3; round < 13; round++) await run(100 + 2 * round);
  assert.equal(setting.pool.count().createdSpaces - createdSpaces, 0);
});

setFlagsFromString('--expose_gc');
const runGC = runInNewContext('gc') as () => void;

function watchMemory(pool: Pool, number: number, growPages = 0): { size: number; waitCollected: () => Promise<void> } {
  let collected = false;
  const watch = new FinalizationRegistry(() => { collected = true; });
  const size = (() => {
    const memory = pool.memoryOf(number)!;
    if (growPages) memory.grow(growPages);
    watch.register(memory, 'target');
    return memory.buffer.byteLength;
  })();
  return {
    size,
    async waitCollected() {
      for (let attempt = 0; attempt < 20 && !collected; attempt++) {
        runGC();
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      assert.ok(collected, 'pool thread FinalizationRegistry should fire');
    },
  };
}

/** Clears FakeWorker memory references so pool-thread GC can run while the fake worker still models an active browser isolate. */
function dropFakeRefs(...workers: FakeWorker[]): void {
  for (const worker of workers) {
    worker.memories.clear();
    for (const message of worker.messages) {
      if (message.type === 'start') {
        message.space.memories = undefined;
        if (message.parent) message.parent.memories = undefined;
      }
    }
  }
}

test('repeated forks from a live parent reuse cached parent memory without re-sending memories or creating workers', () => {
  const setting = new Setting({ spareSpaces: 0, spareWorkers: 0 });
  const parent = setting.start('program', 1, 'sh');
  const first = setting.start('fork', 2, 'sh', { parent: 1 });
  assert.ok(first.worker.lastStart.parent?.memories, 'first fork introduces parent memory to the worker');
  setting.end(first);

  const workersBefore = setting.workers.length;
  for (let memory = 3; memory <= 12; memory++) {
    const child = setting.start('fork', memory, 'sh', { parent: 1 });
    assert.equal(child.worker, first.worker, 'reuses the same warm worker');
    assert.equal(child.worker.lastStart.parent?.memories, undefined, 'cached live parent is not re-sent');
    setting.end(child);
  }
  assert.equal(setting.workers.length, workersBefore);
  assert.equal(first.worker.isTerminated, false);
});

test('a dead parent memory held by a busy child stays in the room count until the holding worker terminates', async () => {
  const setting = new Setting({ spareSpaces: 0, spareWorkers: 0 });
  const parent = setting.start('program', 1, 'big');
  const { size: parentSize, waitCollected } = watchMemory(setting.pool, 1);
  const child = setting.start('fork', 2, 'child', { parent: 1 });
  const beforeStop = setting.pool.room().reserved;

  dropFakeRefs(parent.worker, child.worker);
  setting.pool.stop(1);
  assert.equal(parent.worker.isTerminated, true);
  assert.equal(child.worker.isTerminated, false);
  assert.deepEqual(setting.askedPauses, [{ thread: child.thread, pause: 2000 }]);

  await waitCollected();
  // Even after the pool thread collected its reference, the busy child worker still holds the parent in Chromium.
  assert.equal(setting.pool.count().memories, 2);
  assert.ok(setting.pool.room().reserved >= beforeStop - 12 * 2 ** 20);

  // Ending the child terminates the stale worker and releases the dead parent's charge.
  const beforeEnd = setting.pool.room().reserved;
  setting.end(child);
  assert.equal(child.worker.isTerminated, true);
  assert.equal(setting.pool.count().memories, 1);
  assert.ok(beforeEnd - setting.pool.room().reserved >= parentSize);
  setting.pool.close();
});

test('multiple busy workers holding a dead parent keep it counted until every holding worker terminates', async () => {
  const setting = new Setting({ spareSpaces: 0, spareWorkers: 0 });
  const parent = setting.start('program', 1, 'big');
  const { size: parentSize, waitCollected } = watchMemory(setting.pool, 1);
  const child1 = setting.start('fork', 2, 'c1', { parent: 1 });
  const child2 = setting.start('fork', 3, 'c2', { parent: 1 });

  dropFakeRefs(parent.worker, child1.worker, child2.worker);
  setting.pool.stop(1);
  await waitCollected();
  assert.equal(setting.pool.count().memories, 3);

  setting.end(child1);
  assert.equal(child1.worker.isTerminated, true);
  assert.equal(setting.pool.count().memories, 3, 'second worker still holds parent');

  const beforeSecondEnd = setting.pool.room().reserved;
  setting.end(child2);
  assert.equal(child2.worker.isTerminated, true);
  assert.equal(setting.pool.count().memories, 2);
  assert.ok(beforeSecondEnd - setting.pool.room().reserved >= parentSize);
  setting.pool.close();
});

test('under memory pressure an always-busy stale child keeps its dead parent counted and gets a shorter pause nudge', async () => {
  const MB = 2 ** 20;
  const setting = new Setting({ spareSpaces: 0, spareWorkers: 0, memoryLimit: 760 * MB, patience: 100, browserPatience: 100 });
  const parent = setting.start('program', 1, 'big');
  const { waitCollected } = watchMemory(setting.pool, 1, 1024);
  const child = setting.start('fork', 2, 'busy', { parent: 1 });

  dropFakeRefs(parent.worker, child.worker);
  setting.pool.stop(1);
  await waitCollected();
  assert.equal(setting.pool.count().memories, 2);

  // A third process must not slip past the limit while child still holds the dead parent.
  setting.pool.start({ kind: 'program', thread: 99, memory: 3, identity: 'third', machine: 183, container: 1 } as Start);
  await new Promise((resolve) => setTimeout(resolve, 180));
  assert.deepEqual(setting.failed, [99]);
  assert.ok(setting.askedPauses.some(({ thread, pause }) => thread === child.thread && pause === 500), 'memory pressure nudges stale worker with PAUSE');

  // Once the busy child exits, the dead parent is released and the next process starts cleanly.
  setting.end(child);
  assert.equal(child.worker.isTerminated, true);
  assert.equal(setting.pool.count().memories, 1);
  const next = setting.start('program', 4, 'fourth');
  assert.ok(next.worker);
  setting.pool.close();
});

test('deferred worker termination during takeSaved keeps dead parent memories counted until handles actually terminate', async () => {
  const setting = new Setting({ spareSpaces: 0, spareWorkers: 0 });
  const parent = setting.start('program', 1, 'big');
  const { size: parentSize, waitCollected } = watchMemory(setting.pool, 1);
  const child = setting.start('fork', 2, 'child', { parent: 1 });

  dropFakeRefs(parent.worker, child.worker);
  setting.pool.stop(1);
  await waitCollected();
  assert.equal(setting.pool.count().memories, 2);

  // Begin takeSaved, then stop child while termination is deferred.
  const saving = setting.pool.takeSaved(1);
  setting.pool.stop(2);
  assert.equal(child.worker.isTerminated, false, 'termination is deferred until takeSaved completes');
  assert.equal(setting.pool.count().memories, 2, 'dead parent stays counted while child termination is deferred');

  const beforeSaved = setting.pool.room().reserved;
  parent.worker.answer({ type: 'saved', container: 1, memory: 2, image: { size: 0, parts: new Uint32Array(), contents: new SharedArrayBuffer(0) } });
  await saving;
  assert.equal(child.worker.isTerminated, true);
  assert.equal(setting.pool.count().memories, 1);
  assert.ok(beforeSaved - setting.pool.room().reserved >= parentSize);
  setting.pool.close();
});

test('a sleeping process discarded via is_ending without waking a worker still counts while a busy child holds it (#357 + #360)', async () => {
  const setting = new Setting({ spareSpaces: 0, spareWorkers: 0 });
  const parent = setting.start('program', 1, 'big');
  const { size: parentSize, waitCollected } = watchMemory(setting.pool, 1);
  const child = setting.start('fork', 2, 'child', { parent: 1 });
  // Parent parks cleanly so its space is alive with 0 running workers, while child still runs with parent in known.
  rest(parent);
  setting.end(parent, { then: HELD });
  assert.equal(parent.worker.isTerminated, false);

  dropFakeRefs(parent.worker, child.worker);
  // Now parent is marked ending and wakes via the is_ending -> #loseThread -> #discard path without spawning a worker.
  setting.isEnding = true;
  setting.pool.start({ kind: 'saved', thread: parent.thread, memory: 1, identity: 'big', machine: 183, container: 1 } as Start);
  assert.equal(parent.worker.isTerminated, true, 'idle parent worker terminated on #discard');
  assert.equal(child.worker.isTerminated, false, 'busy child worker still runs');
  assert.deepEqual(setting.askedPauses, [{ thread: child.thread, pause: 2000 }]);

  await waitCollected();
  assert.equal(setting.pool.count().memories, 2, 'dead parent discarded via #loseThread still counts while busy child holds it');

  const beforeChildEnd = setting.pool.room().reserved;
  setting.end(child);
  assert.equal(child.worker.isTerminated, true);
  assert.equal(setting.pool.count().memories, 1);
  assert.ok(beforeChildEnd - setting.pool.room().reserved >= parentSize);
  setting.pool.close();
});
