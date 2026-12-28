// How large the memories of all programs may be together, see room.ts.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';
import { createCounts, limitOf, Room } from '../src/room.ts';

const memory = (pages: number, maximum = 100) => new WebAssembly.Memory({ initial: pages, maximum, shared: true });
const createWords = () => createCounts(5);

if (isMainThread) {
  test('without a limit, only the browser says no', () => {
    const room = new Room(createWords());
    const own = memory(10);
    assert.ok(room.enlarge(own, 1, 20, 30));
    assert.equal(own.grow(0), 30);
    assert.equal(room.taken, 20);
    assert.ok(room.enlarge(own, 1, 25), 'it is large enough already');
    assert.equal(room.taken, 20);
  });

  test('close to the limit, a memory gets what it needs and nothing more', () => {
    const words = createWords();
    const room = new Room(words);
    room.add(90);
    room.allowed = 100;
    const own = memory(10);
    assert.ok(room.enlarge(own, 1, 20, 40));
    assert.equal(own.grow(0), 20);
    assert.equal(room.taken, 100);
    assert.deepEqual([...words.subarray(0, 5)], [0, 0, 0, 0, 0], 'the counts of threads are somebody else’s');
  });

  test('what a stopped worker was about to add does not count for the next memory with its number', () => {
    const room = new Room(createWords());
    const growing: number[] = [];
    const own = { grow: (pages: number) => (pages && growing.push(room.growthOf(1)), 10) } as unknown as WebAssembly.Memory;
    assert.ok(room.enlarge(own, 1, 30));
    assert.deepEqual([growing, room.growthOf(1)], [[20], 0]);
    const stopped = { grow: (pages: number) => (pages && room.isNew(1), 10) } as unknown as WebAssembly.Memory;
    assert.ok(room.enlarge(stopped, 1, 30));
    assert.equal(room.growthOf(1), 0, 'it went on a little');
    room.isNew(1);
    assert.ok(room.enlarge(own, 1, 30));
    assert.deepEqual(growing, [20, 20]);
  });

  test('a program waits until the pool has made room', async (t) => {
    const threads = createWords();
    const room = new Room(threads);
    room.add(95);
    room.allowed = 100;
    const own = memory(10);
    const worker = new Worker(fileURLToPath(import.meta.url), { workerData: { threads, own } });
    t.after(() => worker.terminate());
    assert.deepEqual(await once(worker, 'message'), ['asks']);
    assert.equal(room.taken, 95, 'nothing is counted that is not there');
    room.add(-50);
    room.hasMore();
    assert.deepEqual(await once(worker, 'message'), [true]);
    assert.equal(own.grow(0), 40);
    assert.equal(room.taken, 75);
  });

  test('in the end it hears that there is none', async (t) => {
    const threads = createWords();
    const room = new Room(threads);
    room.allowed = 5;
    const own = memory(10);
    const worker = new Worker(fileURLToPath(import.meta.url), { workerData: { threads, own } });
    t.after(() => worker.terminate());
    assert.deepEqual(await once(worker, 'message'), ['asks']);
    room.hasNone();
    room.hasMore();
    assert.deepEqual(await once(worker, 'message'), [false]);
    assert.deepEqual(await once(worker, 'message'), ['at once']);
    assert.equal(own.grow(0), 10);
    assert.equal(room.taken, 0);
  });

  test('only Chromium on Linux has a limit, and a page that already uses 1 GB finds it', () => {
    const GB = 2 ** 30;
    const limits = [8, 16, 32, 64].map((limit) => limitOf('Linux', (bytes) => bytes + GB <= limit * GB)! / GB);
    assert.deepEqual(limits, [8, 16, 32, 32]);
    const never = () => assert.fail('there is nothing to find');
    assert.deepEqual([limitOf('macOS', never), limitOf('Windows', never), limitOf(undefined, never)], [undefined, undefined, undefined]);
  });
} else {
  const { threads, own } = workerData as { threads: Int32Array; own: WebAssembly.Memory };
  const room = new Room(threads, () => parentPort!.postMessage('asks'));
  const isDone = room.enlarge(own, 1, 40);
  parentPort!.postMessage(isDone);
  const since = performance.now();
  if (!isDone && !room.enlarge(own, 1, 40) && performance.now() - since < 100) parentPort!.postMessage('at once');
}
