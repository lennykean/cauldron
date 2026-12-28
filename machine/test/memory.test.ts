// The memories of processes: copying them, and knowing how large they are. V8 in Node 25 does not tell a
// worker if one grows while the worker receives it. Then atomic instructions and memory.copy trap in the
// new part.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { isMainThread, parentPort, Worker } from 'node:worker_threads';
import { type HostImports, Kernel, type Memories } from '../src/kernel.ts';
import { Comparer, copyRanges, readRanges } from '../src/memory.ts';

/**
 * (module
 *   (import "env" "memory" (memory 1 2 shared))
 *   (import "program" "memory" (memory 1 2 shared))
 *   (import "shared" "memory" (memory 1 2 shared))
 *   (func (export "host.pages") (result i32)
 *     (i32.add (i32.add (memory.size 0) (memory.size 1)) (memory.size 2))))
 */
const PAGES = 'AGFzbQEAAAABBQFgAAF/AjUDA2VudgZtZW1vcnkCAwECB3Byb2dyYW0GbWVtb3J5AgMBAgZzaGFyZWQGbWVtb3J5AgMBAgMCAQAHDgEKaG9zdC5wYWdlcwAACgwBCgA/AD8Baj8Cags=';

/** Without the cure, a worker misses about one of 20. */
const ROUNDS = 300;

const create = () => new WebAssembly.Memory({ initial: 1, maximum: 2, shared: true });

if (isMainThread) {
  test('parts of memories are empty, or the same as others', () => {
    const [memory, other] = [create(), create()];
    const [bytes, others] = [new Uint8Array(memory.buffer), new Uint8Array(other.buffer)];
    const comparer = new Comparer(memory, other);
    assert.ok(comparer.isEmpty(0, 65_536) && comparer.isSame(4096, 8192, 12_288));
    for (const at of [4096, 4111, 4160, 8191]) {
      bytes[at] = 1;
      assert.ok(!comparer.isEmpty(4096, 8192) && comparer.isEmpty(0, 4096) && comparer.isEmpty(8192, 12_288), `${at}`);
      assert.ok(!comparer.isSame(4096, 8192, 12_288), `${at}`);
      others[at + 8192] = 1;
      assert.ok(comparer.isSame(4096, 8192, 12_288), `${at}`);
      bytes[at] = 0;
      others[at + 8192] = 0;
    }
    assert.ok(!comparer.isEmpty(0, 100), 'it cannot look at that');
  });

  test('a worker learns that a memory has grown while it was on its way', async (t) => {
    const worker = new Worker(fileURLToPath(import.meta.url));
    t.after(() => worker.terminate());
    await once(worker, 'online');
    for (let round = 0; round < ROUNDS; round++) {
      const name = (['kernel', 'program', 'shared'] as const)[round % 3];
      const memory = create();
      const answer = once(worker, 'message');
      worker.postMessage({ [name]: memory });
      const start = performance.now();
      const delay = Math.random() * 0.02;
      while (performance.now() - start < delay);
      memory.grow(1);
      Atomics.store(new Int32Array(memory.buffer), 0, 1);
      assert.deepEqual(await answer, [4], `the memory ${name} in round ${round}`);
    }
  });

  test('a list of ranges cannot make a copy take for ever', () => {
    const [to, from] = [create(), create()];
    const numbers = new Uint32Array(from.buffer);
    numbers.set([0, 4096, 4096, 61_440, 0, 1]);
    copyRanges(to, from, readRanges(from, 0, 2));
    assert.deepEqual(new Uint8Array(to.buffer), new Uint8Array(from.buffer));
    assert.throws(() => copyRanges(to, from, readRanges(from, 0, 3)), /overlap/);
    assert.throws(() => readRanges(from, 0, 0x2000_0000), RangeError);
  });
} else {
  const module = new WebAssembly.Module(Buffer.from(PAGES, 'base64'));
  parentPort!.on('message', async (memories: Partial<Memories>) => {
    const kernel = new Kernel(module, { kernel: create(), program: create(), shared: create(), ...memories }, {} as HostImports);
    const { pages } = kernel.host as unknown as { pages(): number };
    const hasGrown = new Int32Array(Object.values(memories)[0].buffer, 0, 1);
    while (!Atomics.load(hasGrown, 0)) await setImmediate();
    // Time enough to hear of it.
    for (let i = 0; i < 3; i++) await setImmediate();
    for (let i = 0; i < 1000; i++) pages();
    parentPort!.postMessage(pages());
  });
}
