import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Worker } from 'node:worker_threads';
import { CodeLibrary } from '../src/code.ts';
import { Jit, readRegions, SLOT_BASE, SLOTS } from '../src/jit.ts';
import { nameOf, type Translation } from '../src/translations.ts';
import { MISSING, translatedModule } from './modules.ts';

const [ARM64, X86_64] = [183, 62];
/** A file that all containers of an image have in common. */
const IMAGE_FILE = [(1n << 63n) + 1n, 2n, 3n, 4n];
/** Two addresses with the same slot. */
const HERE = 0x40_0000;
const SAME_SLOT = HERE + 4 * SLOTS;

/** A worker's side of the machine, without an emulator. */
class FakeEmulator {
  readonly memory = new WebAssembly.Memory({ initial: 1, maximum: 49_152, shared: true });
  readonly table = new WebAssembly.Table({ element: 'anyfunc', initial: 100 });
  readonly errors: string[] = [];
  /** The modules that it has added to the library. */
  readonly added: WebAssembly.Module[] = [];
  readonly translations = new Map<string, Translation[]>();
  readonly jit: Jit;

  constructor(library = newLibrary()) {
    this.jit = new Jit({
      memory: this.memory,
      shared: new WebAssembly.Memory({ initial: 1, maximum: 1, shared: true }),
      library,
      translations: this.translations,
      onAdded: (module) => this.added.push(module),
      onError: (text) => this.errors.push(text),
    });
    this.jit.attach({ table: this.table, pages: () => 0 });
    this.jit.begin(ARM64);
  }

  install(...regions: [address: number, result: number][]): number {
    const bytes = translatedModule(regions);
    new Uint8Array(this.memory.buffer, 1024, bytes.length).set(bytes);
    return this.jit.imports.install(1024, bytes.length);
  }

  /** Says that code of a file is mapped at an address, as the emulator does. Returns what its translations are called. */
  mapFile(start: number, length: number, key: bigint, { identity = IMAGE_FILE, path = '/lib/libc.so', offset = 0, memoryMode = 0 } = {}): string {
    const at = 32_768;
    new BigUint64Array(this.memory.buffer, at, 4).set(identity);
    const text = new TextEncoder().encode(path);
    new Uint32Array(this.memory.buffer, at + 48, 1)[0] = text.length;
    new Uint8Array(this.memory.buffer, at + 52, text.length).set(text);
    this.jit.imports.map(start, length, key, at, BigInt(offset), memoryMode);
    return nameOf({ machine: ARM64, identity: identity.join(), path, start, length, offset, memoryMode });
  }

  /** The translator outside of all programs has made something. */
  translate(name: string, ...regions: [address: number, result: number][]): void {
    const module = new WebAssembly.Module(translatedModule(regions));
    const addresses = Uint32Array.from(regions, ([address]) => address).sort();
    this.translations.set(name, [...(this.translations.get(name) ?? []), { name, module, regions: addresses, bytes: 100 }]);
  }

  /** Gets to an address for the second time, as the emulator does. Returns the number of the region, or undefined. */
  reach(address: number): number | undefined {
    this.jit.imports.find(address);
    return this.jump(address);
  }

  /** Jumps to an address, as translated code does. Returns the number of the region, or undefined. */
  jump(address: number): number | undefined {
    const [cpu, room] = [256, 1000];
    const result = this.table.get(SLOT_BASE + ((address >>> 2) & (SLOTS - 1)))(cpu, address, room);
    return result === (MISSING | BigInt(address)) ? undefined : Number(result);
  }
}

const newLibrary = () => new CodeLibrary({ maxBytes: 64 << 20 });

test('a module fills the slots of its regions', () => {
  const emulator = new FakeEmulator();
  assert.equal(emulator.install([HERE, 7], [HERE + 64, 8]), 0);
  assert.equal(emulator.jump(HERE), 7);
  assert.equal(emulator.jump(HERE + 64), 8);
  assert.equal(emulator.jump(HERE + 128), undefined);
});

test('a module that is not valid is an error, and nothing else changes', () => {
  const emulator = new FakeEmulator();
  assert.equal(emulator.jit.imports.install(2048, 100), 1);
  assert.equal(emulator.errors.length, 1);
  assert.equal(emulator.jump(HERE), undefined);
});

test('other workers find code by its key', () => {
  const library = newLibrary();
  const [one, two] = [new FakeEmulator(library), new FakeEmulator(library)];
  one.jit.imports.map(HERE, 65_536, 5n);
  one.install([HERE, 7], [HERE + 64, 8]);
  assert.equal(two.jit.imports.find(HERE), 0, 'nothing is mapped there');
  two.jit.imports.map(HERE, 65_536, 6n);
  assert.equal(two.jit.imports.find(HERE), 0, 'other code is mapped there');
  two.jit.imports.map(HERE, 65_536, 5n);
  assert.equal(two.jump(HERE), undefined);
  assert.equal(two.jit.imports.find(HERE + 4), 0);
  assert.equal(two.jit.imports.find(HERE), 1);
  assert.equal(two.jump(HERE), 7);
  assert.equal(two.jump(HERE + 64), 8, 'it came with the same module');
  // Code that arrives later is found too.
  one.install([HERE + 128, 9]);
  assert.equal(two.jit.imports.find(HERE + 128), 1);
  assert.equal(two.jump(HERE + 128), 9);
  // The kernel thread hears of what is new in the library, and of nothing else.
  two.install([HERE + 131_072, 3]);
  assert.deepEqual([one.added.length, two.added.length], [2, 0]);
});

test('other workers get the newest code for an address', () => {
  const library = newLibrary();
  const [one, two] = [new FakeEmulator(library), new FakeEmulator(library)];
  for (const { jit } of [one, two]) jit.imports.map(HERE, 65_536, 5n);
  one.install([HERE, 7], [HERE + 64, 8]);
  one.install([HERE, 9]);
  assert.equal(two.jit.imports.find(HERE), 1);
  assert.equal(two.jump(HERE), 9);
  // This is only in the older module, which also has the older code for the other address.
  assert.equal(two.jit.imports.find(HERE + 64), 1);
  assert.deepEqual([HERE, HERE + 64].map((address) => two.jump(address)), [9, 8]);
});

test('what was translated for all containers is there when the program looks for it', () => {
  const emulator = new FakeEmulator();
  const name = emulator.mapFile(HERE, 65_536, 5n);
  assert.equal(emulator.reach(HERE), undefined);
  emulator.translate(name, [HERE, 7], [HERE + 64, 8]);
  emulator.mapFile(HERE, 65_536, 5n);
  assert.equal(emulator.reach(HERE + 4), undefined);
  assert.equal(emulator.jump(HERE), undefined, 'a thread that only waits does not need it');
  assert.equal(emulator.reach(HERE + 64), 8);
  assert.equal(emulator.jump(HERE), 7, 'the rest of the module has come with it');
  assert.equal(emulator.jit.takeCounts().shared, 2);
  // More comes later.
  emulator.translate(name, [HERE + 128, 9]);
  emulator.jit.end();
  assert.deepEqual(emulator.jit.takeWanted(true), [], 'the next program has not mapped it yet');
  emulator.mapFile(HERE, 65_536, 5n);
  assert.deepEqual([emulator.jump(HERE), emulator.reach(HERE + 128)], [7, 9]);
  assert.equal(emulator.jit.takeCounts().shared, 1);
  // Another version of the file, another place in it, and a process with shared memory have other code.
  for (const [key, other] of Object.entries({ 6: { identity: [IMAGE_FILE[0], 2n, 9n, 4n] }, 7: { offset: 4096 }, 8: { memoryMode: 1 } })) {
    emulator.mapFile(HERE, 65_536, BigInt(key), other);
    assert.equal(emulator.reach(HERE), undefined);
    emulator.mapFile(HERE, 65_536, 5n);
    assert.equal(emulator.reach(HERE), 7);
  }
  // The program has changed a page in the middle. The emulator says it for all three parts.
  emulator.jit.imports.map(HERE + 4096, 4096, 0n);
  emulator.mapFile(HERE, 4096, 10n);
  assert.equal(emulator.reach(HERE), undefined, 'the region could go on in the page that has changed');
});

test('the translator hears what a program has used, and what it has missed', () => {
  const emulator = new FakeEmulator();
  const { jit } = emulator;
  const name = emulator.mapFile(HERE, 65_536, 5n);
  const said = (isOver = false) => jit.takeWanted(isOver).map(({ had, warm, hot }) => [had, [...warm], [...hot]]);
  emulator.reach(HERE + 4);
  assert.deepEqual(said(), [[0, [HERE + 4], []]]);
  emulator.translate(name, [HERE, 7]);
  emulator.mapFile(HERE, 65_536, 5n);
  emulator.reach(HERE + 4);
  assert.deepEqual(said(), [[1, [HERE + 4], []]], 'it is still missing');
  assert.deepEqual(said(true), [], 'the program has used nothing');
  emulator.reach(HERE);
  assert.deepEqual([said(), said(true)], [[], [[1, [], []]]]);
});

test('what the emulator has translated itself stays when a module for all containers comes', () => {
  const emulator = new FakeEmulator();
  const name = emulator.mapFile(HERE, 8 * SLOTS, 5n);
  emulator.install([SAME_SLOT, 1]);
  emulator.install([HERE + 4, 2]);
  // The first region of each slot gets it.
  emulator.translate(name, [HERE, 11], [SAME_SLOT, 12], [HERE + 4, 13], [HERE + 8, 14]);
  emulator.mapFile(HERE, 8 * SLOTS, 5n);
  assert.equal(emulator.reach(HERE + 8), 14);
  assert.deepEqual([SAME_SLOT, HERE + 4].map((address) => emulator.jump(address)), [1, 2]);
  assert.equal(emulator.reach(HERE), 11);
  assert.equal(emulator.reach(SAME_SLOT), 1);
});

test('for another processor, the same file is other code', () => {
  const emulator = new FakeEmulator();
  emulator.translate(emulator.mapFile(HERE, 65_536, 5n), [HERE, 7]);
  assert.equal(emulator.reach(HERE), 7);
  emulator.jit.end();
  emulator.jit.begin(X86_64);
  emulator.mapFile(HERE, 65_536, 5n);
  assert.equal(emulator.jump(HERE), undefined);
  assert.equal(emulator.reach(HERE), undefined);
  assert.equal(emulator.jit.takeWanted()[0].machine, X86_64);
  emulator.jit.begin(ARM64);
  emulator.mapFile(HERE, 65_536, 5n);
  assert.equal(emulator.reach(HERE), 7);
});

test('regions of one module can have the same slot', () => {
  const emulator = new FakeEmulator();
  emulator.translate(emulator.mapFile(HERE, 8 * SLOTS, 1n), [HERE, 1], [HERE + 4, 2], [SAME_SLOT, 3], [SAME_SLOT + 4, 4]);
  const { imports } = emulator.jit;
  imports.find(HERE);
  assert.deepEqual([HERE, HERE + 4, SAME_SLOT].map((address) => emulator.jump(address)), [1, 2, undefined]);
  assert.equal(imports.find(SAME_SLOT), 1);
  assert.equal(emulator.jump(SAME_SLOT), 3);
  assert.equal(emulator.jump(HERE), undefined);
  assert.equal(imports.find(HERE), 1);
  assert.equal(emulator.jump(HERE), 1);
  imports.map(HERE, 8 * SLOTS, 0n);
  assert.deepEqual([HERE, SAME_SLOT, SAME_SLOT + 4].map((address) => imports.find(address)), [0, 0, 0]);
});

test('what nobody has is remembered', () => {
  const emulator = new FakeEmulator();
  const { jit } = emulator;
  jit.imports.map(0x1000_0000, 4096, 0n);
  emulator.mapFile(HERE, 65_536, 5n);
  emulator.install([HERE + 256, 1]);
  for (const address of [HERE, HERE + 4, HERE + 8, HERE + 4, HERE + 256, 0x1000_0000]) jit.imports.find(address);
  const [{ warm, hot, had, ...file }, ...others] = jit.takeWanted();
  assert.equal(had, 0);
  assert.deepEqual(others, []);
  assert.deepEqual([[...warm], [...hot]], [[HERE, HERE + 8], [HERE + 4]]);
  assert.deepEqual(file, {
    machine: ARM64, identity: IMAGE_FILE.join(), path: '/lib/libc.so', start: HERE, length: 65_536, offset: 0, memoryMode: 0,
  });
  // The same again is no news, but that somebody wants it again is, once.
  for (const address of [HERE, HERE + 4, HERE + 4]) jit.imports.find(address);
  assert.deepEqual(jit.takeWanted().map(({ warm, hot }) => [[...warm], [...hot]]), [[[], [HERE]]]);
  jit.imports.find(HERE);
  assert.deepEqual(jit.takeWanted(), []);
  // Nobody else has this file.
  emulator.mapFile(HERE, 65_536, 6n, { identity: [1n, 2n, 3n, 4n] });
  jit.imports.find(HERE);
  assert.deepEqual(jit.takeWanted(), []);
});

test('a program can write anything where the emulator keeps the files', () => {
  const emulator = new FakeEmulator();
  const { imports } = emulator.jit;
  imports.map(HERE, 65_536, 5n, 0xffff_fff8, 0n, 0);
  imports.map(HERE, 65_536, 6n, 12_345, 0n, 0);
  new BigUint64Array(emulator.memory.buffer, 4096, 1)[0] = IMAGE_FILE[0];
  new Uint32Array(emulator.memory.buffer, 4096 + 48, 1)[0] = 0xffff_ffff;
  imports.map(HERE, 65_536, 7n, 4096, -1n, 5);
  imports.find(HERE);
  assert.equal(emulator.jit.takeWanted()[0].path.length, 204);
});

test('keys can be any 64-bit number', () => {
  const library = newLibrary();
  const keys = [-1n, -(2n ** 63n), 2n ** 63n - 1n, -0x7234_5678_9abc_def1n, 1n];
  for (const [index, key] of keys.entries()) {
    const [one, two] = [new FakeEmulator(library), new FakeEmulator(library)];
    for (const { jit } of [one, two]) jit.imports.map(HERE, 65_536, key);
    one.install([HERE, 100 + index]);
    assert.equal(two.jit.imports.find(HERE), 1);
    assert.equal(two.jump(HERE), 100 + index);
  }
});

test('the next program keeps what it has in common with the last one', () => {
  const emulator = new FakeEmulator();
  const { imports } = emulator.jit;
  const LIBRARY = 0x600_0000;
  imports.map(HERE, 65_536, 1n);
  imports.map(LIBRARY + 4096, 65_536, 2n);
  imports.map(0x1000_0000, 4096, 0n);
  emulator.install([HERE, 7]);
  emulator.install([LIBRARY + 4096, 8]);
  emulator.install([0x1000_0100, 9]);
  emulator.jit.end();
  assert.equal(emulator.jump(0x1000_0100), undefined, 'code that is not from a file');
  imports.map(HERE, 4096, 3n);
  imports.map(LIBRARY + 4096, 65_536, 2n);
  assert.equal(emulator.jump(HERE), undefined, 'another program');
  assert.equal(emulator.jump(LIBRARY + 4096), 8, 'the same library');
});

test('mapping something in the middle only takes out what was there', () => {
  const emulator = new FakeEmulator();
  const { imports } = emulator.jit;
  imports.map(HERE, 3 * 4096, 1n);
  emulator.install([HERE, 1], [HERE + 4096, 2], [HERE + 8192, 3]);
  imports.map(HERE + 4096, 4096, 0n);
  assert.deepEqual([0, 4096, 8192].map((offset) => emulator.jump(HERE + offset)), [1, undefined, 3]);
  assert.equal(imports.find(HERE + 4096), 0, 'the program has changed it');
  imports.map(HERE, 3 * 4096, 1n);
  assert.equal(imports.find(HERE + 4096), 1);
  assert.deepEqual([0, 4096, 8192].map((offset) => emulator.jump(HERE + offset)), [1, 2, 3]);
});

test('two regions with the same slot can take turns', () => {
  const emulator = new FakeEmulator();
  const { imports } = emulator.jit;
  imports.map(HERE, 8 * SLOTS, 1n);
  emulator.install([HERE, 1]);
  emulator.install([SAME_SLOT, 2]);
  for (let round = 0; round < 3; round++) {
    assert.equal(imports.find(HERE), 1);
    assert.equal(emulator.jump(HERE), 1);
    assert.equal(imports.find(SAME_SLOT), 1);
    assert.equal(emulator.jump(SAME_SLOT), 2);
  }
  assert.equal(emulator.jit.takeCounts().reused, 0, 'it compiled something again');
  imports.map(HERE, 4096, 2n);
  assert.equal(imports.find(HERE), 0);
  assert.equal(emulator.jump(SAME_SLOT), 2);
});

test('a library that is full takes nothing more', () => {
  const library = new CodeLibrary({ maxBytes: 4 << 20 });
  const bytes = translatedModule([[HERE, 1]]);
  const large = new Uint8Array(3 << 20);
  large.set(bytes);
  library.add(1n, large, [HERE]);
  library.add(2n, large, [HERE]);
  library.add(3n, bytes, [HERE]);
  assert.deepEqual([1n, 2n, 3n].map((key) => library.find(key, HERE)?.length), [large.length, undefined, bytes.length]);
});

test('the library finds a module by its key and any of its regions', () => {
  const library = newLibrary();
  // The emulator's keys can have any of the 64 bits, and arrive here as signed numbers. Two pairs have the same lower half.
  const keys = [1n, 0x9abc_def0n, 0x7fff_ffff_ffff_ffffn, -1n, 5n - 2n ** 63n, 5n];
  const addresses = [HERE, SAME_SLOT, 0xbfff_fffc];
  for (const [index, key] of keys.entries()) library.add(key, Uint8Array.of(index), addresses);
  for (const [index, key] of keys.entries()) {
    assert.deepEqual(addresses.map((address) => library.find(key, address)?.[0]), [index, index, index], `${key}`);
    assert.equal(library.find(key, HERE + 4), undefined);
  }
  library.add(5n, Uint8Array.of(100), [SAME_SLOT]);
  assert.deepEqual([HERE, SAME_SLOT].map((address) => library.find(5n, address)?.[0]), [5, 100], 'the newest one');
  assert.equal(library.find(6n, HERE), undefined);
});

test('threads can add code at the same time', async () => {
  const library = newLibrary();
  const script = `
    const { workerData } = require('node:worker_threads');
    (async () => {
      const { CodeLibrary } = await import(workerData.code);
      const { translatedModule } = await import(workerData.modules);
      const library = new CodeLibrary(workerData.buffer);
      for (let index = 0; index < 3000; index++) {
        const address = 0x40_0000 + 64 * (index * 4 + workerData.thread);
        const regions = Array.from({ length: 30 }, (_, at) => address + 4 * at);
        library.add(BigInt(index % 7), translatedModule(regions.map((address) => [address, index])), regions);
      }
    })();`;
  const workers = [0, 1, 2, 3].map((thread) => new Worker(script, {
    eval: true,
    workerData: {
      thread,
      buffer: library.buffer,
      code: new URL('../src/code.ts', import.meta.url).href,
      modules: new URL('./modules.ts', import.meta.url).href,
    },
  }));
  await Promise.all(workers.map((worker) => new Promise((resolve, reject) => {
    worker.on('exit', resolve);
    worker.on('error', reject);
  })));
  for (let index = 0; index < 12_000; index++) {
    const address = HERE + 64 * index;
    // Its regions reach into the one behind it, which is from another thread.
    const module = library.find(BigInt((index >>> 2) % 7), address + 60)!;
    assert.deepEqual([...readRegions(module)], Array.from({ length: 30 }, (_, at) => address + 4 * at));
    if (index % 100 === 0) assert.ok(WebAssembly.validate(module.slice()));
  }
  assert.equal(library.count, 12_000);
});
