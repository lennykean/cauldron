// How much memory a process uses, from the tables that the emulator leaves in it.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { countEmulated, countWasm, countWasted, forgetWasted, Pages } from '../src/count-memory.ts';
import { MemoryCounts, type Memories } from '../src/memory-counts.ts';
import type { Kernel } from '../src/kernel.ts';

const PAGE = 4096;
const MB = 1 << 20;
const BASE = 0x0e00_0000;
const TABLE = BASE + 0x48_0000;
/** Somewhere in the emulator's data. */
const USED = BASE + 0x1_0000;
const CLEARED = BASE + 0x10_0000;
const READ = 1, WRITE = 2, EXECUTE = 4;
const PRIVATE = 0, SHARED = 1, STACK = 3, OWN = 7;
const WAS_WRITABLE = 8;

class Process {
  readonly memory = new WebAssembly.Memory({ initial: 0x1000, maximum: 0x1000, shared: true });
  readonly view = new DataView(this.memory.buffer);
  #count = 0;

  constructor() {
    this.view.setUint32(16, BASE, true);
    this.view.setUint32(24, USED, true);
    this.view.setUint32(28, CLEARED, true);
  }

  /** The emulator has cleared these pages. */
  clear(start: number, count: number): this {
    for (let page = start / PAGE; page < start / PAGE + count; page++) {
      const byte = CLEARED + (page >>> 3);
      this.view.setUint8(byte, this.view.getUint8(byte) | (1 << (page & 7)));
    }
    return this;
  }

  /** `used` are the first pages that could have been written, and `full` those with something in them. */
  map(start: number, length: number, { kind = PRIVATE, protection = READ, file = 0, flags = 0, used = length / PAGE, full = [] as number[] } = {}): this {
    const at = TABLE + 24 * this.#count++;
    this.view.setUint32(at, start, true);
    this.view.setUint32(at + 4, start + length, true);
    this.view.setUint16(at + 16, file, true);
    this.view.setUint8(at + 20, protection);
    this.view.setUint8(at + 21, kind);
    this.view.setUint16(at + 22, flags, true);
    if (kind === SHARED) return this;
    for (let page = start / PAGE; page < start / PAGE + used; page++) {
      const byte = USED + (page >>> 3);
      this.view.setUint8(byte, this.view.getUint8(byte) | (1 << (page & 7)));
    }
    for (const page of full) this.view.setUint8(start + page * PAGE + 9, 1);
    return this;
  }
}

test('empty pages are wasted if the program has given them back', () => {
  const { memory } = new Process()
    .map(4 * MB, 40 * PAGE, { used: 30 })
    // Nobody has cleared the pages behind these, so the browser has no RAM for them.
    .clear(4 * MB, 12)
    .clear(4 * MB + 35 * PAGE, 4);
  for (const page of [3, 9]) new Uint8Array(memory.buffer, 4 * MB + page * PAGE, PAGE).fill(1);
  assert.equal(countWasted(memory), 14 * PAGE);
  forgetWasted(memory);
  assert.equal(countWasted(memory), 0);
});

test('each part of a process counts where Linux counts it', () => {
  const shared = new WebAssembly.Memory({ initial: 32, maximum: 64, shared: true });
  new Uint8Array(shared.buffer)[5 * PAGE] = 1;
  const { memory } = new Process()
    .map(4 * MB, 10 * PAGE, { protection: READ | EXECUTE, file: 1 })
    .map(5 * MB, 4 * PAGE, { protection: READ | WRITE, file: 1, flags: WAS_WRITABLE, full: [0, 2] })
    .map(6 * MB, 20 * PAGE, { protection: READ | EXECUTE, file: 2 })
    .map(8 * MB, 100 * PAGE, { protection: READ | WRITE, full: [0, 1, 99] })
    // Reserved, and nobody can have written there.
    .map(16 * MB, 64 * MB, { protection: 0, used: 0 })
    .map(BASE, 24 * MB, { kind: OWN, used: 32, full: [3] })
    .map(BASE + 24 * MB, 8 * MB, { kind: STACK, protection: READ | WRITE, full: [2047, 2046] })
    .map(0xc000_0000 + 4 * PAGE, 4 * PAGE, { kind: SHARED, protection: READ | WRITE });
  const { own, ...use } = countEmulated(memory, shared);
  const stack = 132 << 10;
  assert.deepEqual(use, {
    size: 138 * PAGE + 64 * MB + stack,
    // The last page of the third part is behind too many zeros.
    resident: (30 + 2 + 2 + 2 + 1) * PAGE,
    files: 30 * PAGE,
    shared: PAGE,
    code: 10 * PAGE,
    libraries: 20 * PAGE,
    data: 104 * PAGE,
    stack,
  });
  // The emulator has a page, and two with the bits. What is shared belongs to nobody.
  assert.equal(own, (30 + 2 + 2 + 2 + 1 + 2) * PAGE);
});

test('what is empty counts nothing, and a part of a large memory is found', () => {
  const memory = new WebAssembly.Memory({ initial: 0x2000, maximum: 0x2000, shared: true });
  const words = new Uint32Array(memory.buffer);
  const pages = new Pages(memory);
  assert.equal(pages.sizeOf(0, 512 * MB), 0);
  for (let page = 0; page < 40; page++) words[(300 * MB + page * PAGE) / 4] = 1;
  assert.equal(pages.sizeOf(300 * MB, 512 * MB), 40 * PAGE);
});

test('a program in wasm has one memory for everything, and nonsense in the tables ends', () => {
  const memory = new WebAssembly.Memory({ initial: 16, maximum: 16, shared: true });
  new Uint8Array(memory.buffer).fill(1, 0, 3 * PAGE);
  assert.deepEqual([countWasm(memory).size, countWasm(memory).resident], [16 * 65536, 3 * PAGE]);
  new Uint8Array(memory.buffer).fill(0xff);
  assert.equal(countEmulated(new Process().map(4 * MB, PAGE, { full: [0] }).map(MB, PAGE).memory, undefined).size, PAGE, 'it stops where the order is wrong');
  assert.doesNotThrow(() => countEmulated(memory, undefined));
});

test('MemoryCounts costs nothing without limits and adapts cadence near the limit', () => {
  let measured = 0;
  let used = 0;
  const kernelMemory = new WebAssembly.Memory({ initial: 1, maximum: 1 });
  const kernel = {
    memory: kernelMemory,
    with: (_bytes: number, fn: (address: number) => unknown) => fn(0),
    host: {
      next_count: () => 0,
      counted: () => {},
      shared_ranges: () => 0,
      counted_shared: () => 0,
      check_memory_limit: () => used,
      take_growth_check: () => 0,
    },
  } as unknown as Kernel;
  const memories: Memories = {
    measure: () => {
      measured++;
      return { size: 4 * MB, resident: 2 * MB, files: 0, shared: 0, code: 0, libraries: 0, data: 2 * MB, stack: 0, own: 2 * MB };
    },
    outdated: () => [],
    processesOf: () => [1],
    containerOf: () => 1,
    measureShared: () => 0,
  };
  const counts = new MemoryCounts(kernel, memories);
  assert.equal(counts.nextDelay(), Infinity);
  counts.checkLimits();
  assert.equal(measured, 0, 'unlimited containers are never counted');

  counts.setLimit(1, 20 * MB);
  used = 4 * MB; // 20% (< 50%) -> 1000 ms
  counts.checkLimits();
  assert.equal(measured, 1);
  assert.ok(counts.nextDelay() > 800 && counts.nextDelay() <= 1000, `far delay ${counts.nextDelay()}`);

  used = 12 * MB; // 60% (50-80%) -> 300 ms
  counts.checkLimits(performance.now() + 2000);
  assert.ok(counts.nextDelay() > 200 && counts.nextDelay() <= 300, `mid delay ${counts.nextDelay()}`);

  used = 18 * MB; // 90% (>= 80%) -> 100 ms
  counts.checkLimits(performance.now() + 5000);
  assert.ok(counts.nextDelay() > 50 && counts.nextDelay() <= 100, `near delay ${counts.nextDelay()}`);

  counts.end(1);
  assert.equal(counts.nextDelay(), Infinity);
});

test('counting cost with 1 and 30 processes stays well below 1% of one CPU', (t) => {
  const make = () =>
    new Process()
      .map(4 * MB, 64 * PAGE, { protection: READ | EXECUTE, file: 1 })
      .map(6 * MB, 128 * PAGE, { protection: READ | EXECUTE, file: 2 })
      .map(8 * MB, 256 * PAGE, { protection: READ | WRITE, used: 128, full: [0, 1, 10, 50, 100, 127] })
      .map(BASE + 24 * MB, 8 * MB, { kind: STACK, protection: READ | WRITE, full: [2047, 2046] }).memory;
  const procs = Array.from({ length: 30 }, make);
  // Warm up JIT.
  for (let i = 0; i < 10; i++) countEmulated(procs[0]!, undefined);
  const measureAll = (count: number, rounds: number) => {
    const start = performance.now();
    for (let r = 0; r < rounds; r++) for (let i = 0; i < count; i++) countEmulated(procs[i]!, undefined);
    return (performance.now() - start) / rounds;
  };
  const oneMs = measureAll(1, 200);
  const thirtyMs = measureAll(30, 50);
  t.diagnostic(`count cost: 1 process = ${oneMs.toFixed(3)} ms (${(oneMs / 1000 * 100).toFixed(3)}% CPU at 1s), 30 processes = ${thirtyMs.toFixed(3)} ms (${(thirtyMs / 1000 * 100).toFixed(3)}% CPU at 1s)`);
  assert.ok(thirtyMs < 10, `30-process count took ${thirtyMs.toFixed(2)} ms (>= 1% of 1s)`);
});

test('counting cost for one process with 1 GB of resident memory', (t) => {
  // 16384 Wasm pages = 1 GB; map 1 GB (minus low reserve) and touch 256k 4 KB pages.
  const totalPages = 0x4000;
  const memory = new WebAssembly.Memory({ initial: totalPages, maximum: totalPages, shared: true });
  const view = new DataView(memory.buffer);
  view.setUint32(16, BASE, true);
  view.setUint32(24, USED, true);
  view.setUint32(28, CLEARED, true);
  // Map 900 MB above BASE+32 MB so it sits inside 1 GB without overlapping emulator metadata.
  const start = 0x1000_0000;
  const length = 768 * MB;
  const count = length / PAGE;
  view.setUint32(TABLE, start, true);
  view.setUint32(TABLE + 4, start + length, true);
  view.setUint16(TABLE + 16, 0, true);
  view.setUint8(TABLE + 20, READ | WRITE);
  view.setUint8(TABLE + 21, PRIVATE);
  view.setUint16(TABLE + 22, 0, true);
  const bytes = new Uint8Array(memory.buffer);
  const firstPage = start / PAGE;
  for (let p = firstPage; p < firstPage + count; p++) {
    bytes[USED + (p >>> 3)]! |= 1 << (p & 7);
    bytes[p * PAGE] = 1;
  }
  countEmulated(memory, undefined);
  const rounds = 5;
  const began = performance.now();
  let use;
  for (let r = 0; r < rounds; r++) use = countEmulated(memory, undefined);
  const ms = (performance.now() - began) / rounds;
  assert.equal(use!.resident, length);
  t.diagnostic(`count cost (1 large process, 768 MB resident in 1 GB memory): ${ms.toFixed(3)} ms`);
});
