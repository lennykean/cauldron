// What is kept of a process that sleeps, and how it gets back into a memory.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compareFiles, copyOut, putBack, readRest, sizeOfRest, without } from '../src/asleep.ts';
import type { Kernel } from '../src/kernel.ts';

const PAGE = 4096;
const createMemory = () => new WebAssembly.Memory({ initial: 32, maximum: 64, shared: true });
const IDENTITY = '1,2,3,4';

/** A kernel with one file, which counts how often it is open. */
class FakeKernel {
  readonly memory = createMemory();
  open = 0;
  contents: Uint8Array;
  readonly host = {
    open_file: () => (this.open++, 5),
    close_file: () => void this.open--,
    identify_file: (_file: number, to: number) => (new BigUint64Array(this.memory.buffer, to, 4).set([1n, 2n, 3n, 4n]), 0),
    read_file: (_file: number, position: number, to: number, length: number) => {
      const part = this.contents.subarray(position, position + length);
      new Uint8Array(this.memory.buffer).set(part, to);
      return part.length;
    },
  };

  constructor(contents: Uint8Array) {
    this.contents = contents;
  }

  with<T>(_size: number, use: (address: number) => T): T {
    return use(1 << 20);
  }

  withBytes<T>(_bytes: string, use: (address: number, length: number) => T): T {
    return use(0, 0);
  }

  check(result: number): number {
    return result;
  }

  get real(): Kernel {
    return this as unknown as Kernel;
  }
}

test('parts of files are left out of ranges', () => {
  const parts = [{ start: 60, length: 20, offset: 0 }, { start: 10, length: 20, offset: 0 }];
  assert.deepEqual([...without(Uint32Array.of(0, 100, 200, 5), parts)], [0, 10, 30, 30, 80, 20, 200, 5]);
  assert.deepEqual([...without(Uint32Array.of(15, 50), parts)], [30, 30]);
  assert.deepEqual([...without(Uint32Array.of(12, 5), parts)], []);
});

test('only what is not in the file and not zero is kept, and everything comes back', async () => {
  const contents = new Uint8Array(5 * PAGE + 100).map((_, index) => index % 251);
  const kernel = new FakeKernel(contents);
  const memory = createMemory();
  const bytes = new Uint8Array(memory.buffer);
  const file = { path: '/bin/program', identity: IDENTITY, start: 16 * PAGE, length: 6 * PAGE, offset: 0 };
  bytes.set(contents, file.start);
  bytes[file.start + 2 * PAGE + 7]++; // A debugger was here.
  bytes[40 * PAGE + 5] = 9;
  const used = Uint32Array.of(16 * PAGE, 6 * PAGE, 40 * PAGE, 10 * PAGE);
  const rest = await compareFiles(kernel.real, 1, memory, copyOut(memory, used, [file]), () => true);
  // The changed page, the last one of the file, where it ends, and the one with a 9.
  assert.equal(sizeOfRest(rest!), 3 * PAGE);
  assert.equal(kernel.open, 1);
  assert.equal(readRest(rest!, 40 * PAGE, 10)[5], 9);
  const other = createMemory();
  putBack(kernel.real, other, rest!);
  assert.equal(Buffer.compare(new Uint8Array(other.buffer).slice(), bytes.slice()), 0);
});

test('another file with that name does not count, and nothing stays open', async () => {
  const kernel = new FakeKernel(new Uint8Array(PAGE).fill(1));
  const memory = createMemory();
  new Uint8Array(memory.buffer).fill(1, 16 * PAGE, 17 * PAGE);
  const file = { path: '/bin/program', identity: '9,9,9,9', start: 16 * PAGE, length: PAGE, offset: 0 };
  const copied = copyOut(memory, Uint32Array.of(16 * PAGE, PAGE), [file]);
  const rest = await compareFiles(kernel.real, 1, memory, copied, () => true);
  assert.deepEqual([rest!.files.length, sizeOfRest(rest!), kernel.open], [0, PAGE, 0]);
  const same = copyOut(memory, Uint32Array.of(16 * PAGE, PAGE), [{ ...file, identity: IDENTITY }]);
  assert.equal(await compareFiles(kernel.real, 1, memory, same, () => false), null);
  assert.equal(kernel.open, 0);
  // A program can write anything into the table that the parts come from.
  const everywhere = Array.from({ length: 40 }, () => ({ ...file, length: PAGE * 32 }));
  await assert.rejects(compareFiles(kernel.real, 1, memory, { ...copied, files: everywhere }, () => true), /overlap/);
});

test('files that somebody else has closed meanwhile are not closed again', async () => {
  const kernel = new FakeKernel(new Uint8Array(PAGE));
  const memory = createMemory();
  const file = { path: '/bin/program', identity: IDENTITY, start: 16 * PAGE, length: PAGE, offset: 0 };
  const open = new Map<string, number>();
  let isOver = false;
  const comparing = compareFiles(kernel.real, 1, memory, copyOut(memory, new Uint32Array(), [file]), () => !isOver, open);
  assert.deepEqual([kernel.open, open.size], [1, 1]);
  for (const _ of open) kernel.host.close_file();
  open.clear();
  isOver = true;
  assert.equal(await comparing, null);
  assert.equal(kernel.open, 0);
});
