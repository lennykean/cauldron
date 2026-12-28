// Translated code for all containers, on the kernel thread's side. The kernel and the
// translator are fakes.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Kernel } from '../src/kernel.ts';
import type { Pack } from '../src/packs.ts';
import type { Platform } from '../src/platform.ts';
import { type FileCode, type Job, type KnownTranslations, Translations, type TranslationOptions } from '../src/translations.ts';
import { translatedModule } from './modules.ts';

const ARM64 = 183;
const START = 0x40_0000;
const ENOENT = 2;

interface File {
  identity: bigint[];
  contents: Uint8Array;
}

const IDENTITY = [(1n << 63n) + 7n, 2n, 0n, 100_000n];

const code = (more: Partial<FileCode> = {}): FileCode => ({
  machine: ARM64,
  identity: IDENTITY.join(),
  path: '/lib/libc.so',
  start: START,
  length: 65_536,
  offset: 4096,
  memoryMode: 0,
  ...more,
});

/** `count` addresses, beginning at number `first`. */
const addresses = (count: number, first = 0) => Uint32Array.from({ length: count }, (_, index) => START + 4 * (first + index));
const none = new Uint32Array();

class Setting {
  readonly files = new Map<string, File>([
    ['/lib/libc.so', { identity: IDENTITY, contents: Uint8Array.from({ length: 100_000 }, (_, at) => at % 251) }],
  ]);
  readonly jobs: Job[] = [];
  /** The sizes of what was read. */
  readonly pieces: number[] = [];
  readonly log: string[] = [];
  open = 0;
  /** How many workers were started, and are there now. */
  workers = 0;
  running = 0;
  /** How often the worker was told that there is no work. */
  rests = 0;
  /** Set this to make the translator fail. */
  failure = '';
  /** How many milliseconds the translator takes for everything, or Infinity if it hangs. */
  duration = 1;
  /** What is on disk, by the IDs of images, and what was brought from there. */
  readonly packs: Map<string, Pack[]>;
  readonly loads: string[] = [];
  readonly translations: Translations;

  constructor(options: Partial<TranslationOptions> = {}, packs?: Map<string, Pack[]>) {
    this.packs = packs ?? new Map();
    const start = { base: '', packs: packs && { images: '' } };
    this.translations = new Translations(this.#platform(), this.#kernel(), start, (text) => this.log.push(text), { quietTime: 0, ...options });
  }

  #kernel(): Kernel {
    const memory = new WebAssembly.Memory({ initial: 64, maximum: 64, shared: true });
    const opened: (File | undefined)[] = [undefined];
    const host = {
      allocate: () => 1024,
      release: () => {},
      open_file: (_container: number, path: number, length: number) => {
        const file = this.files.get(new TextDecoder().decode(new Uint8Array(memory.buffer, path, length).slice()));
        if (!file) return -ENOENT;
        this.open++;
        return opened.push(file) - 1;
      },
      identify_file: (file: number, to: number) => {
        new BigUint64Array(memory.buffer, to, 4).set(opened[file]!.identity);
        return 0;
      },
      read_file: (file: number, position: number, to: number, length: number) => {
        const part = opened[file]!.contents.subarray(position, position + length);
        new Uint8Array(memory.buffer).set(part, to);
        this.pieces.push(part.length);
        return part.length;
      },
      close_file: () => void this.open--,
    };
    return Object.assign(Object.create(Kernel.prototype), { memory, host });
  }

  #platform(): Platform {
    const startWorker = () => {
      this.workers++;
      this.running++;
      let answer: (message: unknown) => void;
      const load = (id: number, container: number, image: string, known: string[]) => {
        for (const pack of this.packs.get(image) ?? []) {
          if (known.includes(pack.translation.pack!)) continue;
          this.loads.push(pack.translation.pack!);
          answer({ news: 'pack', value: { container, pack } });
        }
        answer({ id });
      };
      const act = ({ id, method, args }: { id?: number; method: string; args: any[] }) => {
        if (id === undefined) return; // The first message.
        if (method === 'rest') return void this.rests++;
        if (this.failure) return answer({ id, error: { name: 'Error', message: this.failure, details: {} } });
        if (method === 'load') return load(id, ...(args as [number, string, string[]]));
        const [job] = args as [Job];
        this.jobs.push(job);
        const module = translatedModule([...job.targets].map((address) => [address, 1]));
        answer({ id, value: { module: new WebAssembly.Module(module), regions: job.targets, bytes: 1000 * job.targets.length } });
      };
      return {
        post: (message: never) => void (this.duration < Infinity && setTimeout(act, this.duration, message)),
        listen: (handler: (message: unknown) => void) => (answer = handler),
        onError: () => {},
        terminate: () => void this.running--,
      };
    };
    return { startWorker, freeMemories: () => {} } as unknown as Platform;
  }

  want(hot: Uint32Array, more: Partial<FileCode> = {}, { warm = none, container = 1, isOver = false, had = 0 } = {}): void {
    this.translations.want(container, [{ ...code(more), warm, hot, had }], isOver);
  }

  /** Waits until there is nothing left to do. */
  async settle(): Promise<void> {
    await this.translations.finish();
    assert.equal(this.open, 0, 'a file is still open');
  }
}

const newWorker = (): KnownTranslations => ({ version: 0, translations: new Set() });

test('what programs look for is translated, and every worker hears of it once', async () => {
  const setting = new Setting();
  const { translations, jobs } = setting;
  const worker = newWorker();
  assert.equal(translations.newsFor(worker), undefined);
  setting.want(addresses(10), {}, { warm: addresses(100, 50) });
  await setting.settle();
  assert.equal(jobs.length, 0, 'too little for a module');
  setting.want(addresses(8, 48));
  await setting.settle();
  const [job] = jobs;
  assert.deepEqual([...job.targets], [...addresses(10), ...addresses(8, 48)]);
  assert.equal(job.always, 0);
  assert.deepEqual([...job.seen].sort(), [...addresses(10), ...addresses(102, 48)].sort(), 'the regions can go on in warm code');
  assert.deepEqual([job.file, job.code.length], [code(), 65_536]);
  assert.deepEqual([...job.code.subarray(0, 300)], Array.from({ length: 300 }, (_, at) => (4096 + at) % 251));
  const news = translations.newsFor(worker)!;
  assert.deepEqual(news.added.map(({ regions }) => regions.length), [18]);
  assert.deepEqual(news.removed, []);
  assert.equal(translations.newsFor(worker), undefined);
  assert.equal(translations.newsFor(newWorker())!.added[0], news.added[0], 'another worker');
  const { files, modules, regions } = translations.count();
  assert.deepEqual([files, modules, regions], [1, 1, 18]);
  translations.close();
});

test('an address gets its own region if it is hot again for a program with the translation', async () => {
  const setting = new Setting();
  const { jobs } = setting;
  const worker = newWorker();
  setting.want(addresses(100));
  await setting.settle();
  // This program has started before the translation was there.
  setting.want(addresses(100));
  await setting.settle();
  assert.equal(jobs.length, 1);
  // This one had it, so these addresses must be inside of another region. Some are not worth it, and some are new.
  setting.want(addresses(30, 90), {}, { had: 1, warm: addresses(50) });
  await setting.settle();
  assert.deepEqual([...jobs[1].targets], [...addresses(30, 90)]);
  assert.equal(jobs[1].always, 10);
  // If that did not help, nothing will.
  setting.want(addresses(10, 90), {}, { had: 2 });
  await setting.settle();
  assert.equal(jobs.length, 2);
  assert.equal(setting.translations.newsFor(worker)!.added.length, 2);
  setting.translations.close();
});

test('the more modules a file has, the more it takes for another one', async () => {
  const setting = new Setting();
  let first = 0;
  const next = async (count: number) => {
    const before = setting.jobs.length;
    setting.want(addresses(count, (first += 100)));
    await setting.settle();
    return setting.jobs.length - before;
  };
  for (let index = 0; index < 9; index++) assert.equal(await next(16), 1);
  assert.equal(await next(16), 0);
  assert.equal(await next(16), 1);
  assert.equal(await next(63), 0);
  setting.translations.close();
});

test('code of the same file at another place, and for shared memory, is something else', async () => {
  const setting = new Setting();
  const worker = newWorker();
  for (const more of [{}, { start: START + 4096 }, { offset: 0 }, { length: 4096 }, { memoryMode: 1 }]) setting.want(addresses(20), more);
  setting.want(addresses(20), { machine: 62 }); // A processor that the translator does not know.
  await setting.settle();
  assert.equal(setting.jobs.length, 5);
  assert.equal(new Set(setting.translations.newsFor(worker)!.added.map(({ name }) => name)).size, 5);
  setting.translations.close();
});

test('only the file counts, and not what a program says about it', async () => {
  const setting = new Setting();
  const worker = newWorker();
  const other = [IDENTITY[0], 3n, 0n, 100_000n].join();
  setting.want(addresses(20), { identity: other });
  // A file that does not come from an image, although the program says so.
  setting.files.set('/own', { identity: [7n, 2n, 0n, 100_000n], contents: new Uint8Array(100_000) });
  setting.want(addresses(20), { identity: '7,2,0,100000', path: '/own' });
  setting.want(addresses(20), { path: '/lib/missing.so', offset: 0 });
  setting.want(addresses(20), { length: 2 ** 31, start: 0 });
  await setting.settle();
  assert.equal(setting.jobs.length, 0);
  assert.equal(setting.translations.newsFor(worker), undefined);
  // It was not wrong for ever: the file can come later.
  setting.files.set('/lib/missing.so', setting.files.get('/lib/libc.so')!);
  setting.want(addresses(20), { path: '/lib/missing.so', offset: 0 });
  await setting.settle();
  assert.equal(setting.jobs.length, 1);
  setting.translations.close();
});

test('between two pieces of a large file, it is not open, and its container can go', async () => {
  const setting = new Setting();
  const contents = Uint8Array.from({ length: 5 << 20 }, (_, at) => at % 251);
  setting.files.set('/bin/large', { identity: IDENTITY, contents });
  setting.want(addresses(20), { path: '/bin/large', offset: 0, length: contents.length });
  while (setting.pieces.length < 2) {
    assert.equal(setting.open, 0);
    await new Promise((resolve) => setImmediate(resolve));
  }
  setting.translations.removeContainer(1);
  assert.deepEqual(setting.pieces, Array(5).fill(1 << 20));
  setting.files.clear();
  await setting.settle();
  assert.deepEqual([setting.jobs.length, setting.pieces.length], [1, 5]);
  assert(Buffer.from(setting.jobs[0].code).equals(contents), 'other contents');
  setting.translations.close();
});

test('the end of a file can be in the middle of its last page', async () => {
  const setting = new Setting();
  setting.want(addresses(20), { offset: 98_304 });
  await setting.settle();
  assert.equal(setting.jobs[0].code.length, 100_000 - 98_304);
  setting.translations.close();
});

test('a program that starts gets one module for everything', async () => {
  const setting = new Setting({ quietTime: 60_000 });
  for (let index = 0; index < 5; index++) setting.want(addresses(20, 20 * index));
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(setting.jobs.length, 0);
  setting.want(addresses(20, 100), {}, { isOver: true });
  await setting.settle();
  assert.deepEqual(setting.jobs.map(({ targets }) => targets.length), [120]);
  setting.translations.close();
  // One that never stops asking does not wait for ever.
  const busy = new Setting({ quietTime: 60_000, maxWait: 50 });
  busy.want(addresses(20));
  await busy.settle();
  assert.equal(busy.jobs.length, 1);
  busy.translations.close();
});

test('a container can go before its files were read', async () => {
  const setting = new Setting({ quietTime: 60_000 });
  const worker = newWorker();
  setting.want(addresses(20));
  const file = setting.files.get('/lib/libc.so')!;
  setting.translations.removeContainer(2);
  assert.deepEqual(setting.pieces, [], 'another container');
  setting.translations.removeContainer(1);
  assert.deepEqual(setting.pieces, [65_536]);
  setting.files.clear();
  setting.want(addresses(20, 20), {}, { isOver: true });
  await setting.settle();
  assert.equal(setting.jobs[0].targets.length, 40);
  assert.equal(setting.translations.newsFor(worker)!.added.length, 1);
  // This one is already gone. What it wanted is still known when the next container has the file.
  setting.want(addresses(50, 40), { offset: 0 }, { isOver: true });
  await setting.settle();
  assert.equal(setting.jobs.length, 1);
  setting.files.set('/lib/libc.so', file);
  setting.want(addresses(1, 90), { offset: 0 }, { isOver: true });
  await setting.settle();
  assert.equal(setting.jobs[1].targets.length, 51);
  assert.equal(setting.translations.newsFor(worker)!.removed.length, 0);
  setting.translations.close();
});

/** About how much memory the code of a file needs, with one module for 20 addresses. */
const SIZE = (512 << 10) + 20 * 64 + 6.5 * 20_000;

test('when there is no room, the code goes that was not in use for the longest time', async () => {
  const setting = new Setting({ maxMemory: 3.3 * SIZE, minAge: 0 });
  const worker = newWorker();
  for (const offset of [0, 4096]) setting.want(addresses(20), { offset });
  await setting.settle();
  const [first, second] = setting.translations.newsFor(worker)!.added;
  setting.want(none, { offset: 0 }, { had: 1, isOver: true }); // A program that had everything.
  setting.want(addresses(20), { offset: 8192 });
  await setting.settle();
  const { added, removed } = setting.translations.newsFor(worker)!;
  assert.deepEqual(removed, [second.name]);
  assert.equal(added.length, 1);
  assert.notEqual(first.name, second.name);
  assert.equal(setting.translations.count().bytes, 40_000);
  setting.translations.close();
});

test('when there is no room for all, those get some that were asked for first', async () => {
  const REGION = 6.5 * 3000;
  const setting = new Setting({ maxMemory: (512 << 10) + 1000 * 64 + 300 * REGION });
  setting.want(addresses(1000));
  await setting.settle();
  assert.deepEqual([...setting.jobs[0].targets], [...addresses(1000)].slice(0, 250));
  // The rest is still wanted, and is there as soon as there is room.
  assert.equal(setting.jobs[0].seen.length, 1000);
  setting.want(Uint32Array.of(START + 4 * 5000), {}, { had: 1 });
  await setting.settle();
  assert.equal(setting.jobs[1].targets[0], addresses(1000)[250]);
  setting.translations.close();
});

test('nobody throws out what is in use for more of its own, only to ask for it again', async () => {
  const setting = new Setting({ maxMemory: 3.3 * SIZE });
  // As a build that starts the same programs again and again.
  for (let round = 0; round < 3; round++) {
    for (let page = 0; page < 4; page++) {
      setting.want(addresses(20), { offset: 4096 * page });
      await setting.settle();
    }
  }
  assert.equal(setting.jobs.length, 2);
  // Another container uses less than this one, so it gets its room.
  setting.want(addresses(20), { offset: 65_536 }, { container: 2 });
  await setting.settle();
  assert.equal(setting.jobs.length, 3);
  assert.equal(setting.translations.count().modules, 2);
  setting.translations.close();
});

test('a container that asks for too much only loses its own code', async () => {
  const setting = new Setting({ maxMemory: 4.5 * SIZE, minAge: 0 });
  const worker = newWorker();
  setting.want(addresses(20), {}, { container: 1 });
  await setting.settle();
  const [first] = setting.translations.newsFor(worker)!.added;
  for (let page = 2; page < 10; page++) {
    setting.want(addresses(20), { offset: 4096 * page }, { container: 2 });
    await setting.settle();
  }
  const { added, removed } = setting.translations.newsFor(worker)!;
  assert.equal(added.length, 3);
  assert.ok(!removed.includes(first.name));
  setting.translations.close();
});

test('a container can only ask for so much work', async () => {
  const setting = new Setting({ budget: 50, budgetPerSecond: 0 });
  setting.duration = 20;
  for (let page = 0; page < 10; page++) {
    setting.want(addresses(20), { offset: 4096 * page }, { container: 1 });
    await setting.settle();
  }
  const { length } = setting.jobs;
  assert.ok(length > 0 && length <= 3, `${length} jobs`);
  setting.want(addresses(20), { offset: 65_536 }, { container: 2 });
  await setting.settle();
  assert.equal(setting.jobs.length, length + 1, 'the other container can go on');
  // Its number can belong to another container later.
  setting.translations.removeContainer(1);
  setting.want(addresses(20), { offset: 81_920 }, { container: 1 });
  await setting.settle();
  assert.equal(setting.jobs.length, length + 2);
  setting.translations.close();
});

test('a translator that breaks gets a few more chances, but not from the same container', async () => {
  const setting = new Setting();
  setting.failure = 'unreachable';
  setting.want(addresses(20));
  await setting.settle();
  assert.match(setting.log[0], /Cannot translate .*libc.so .*unreachable/);
  assert.equal(setting.running, 0);
  setting.failure = '';
  setting.want(addresses(20));
  await setting.settle();
  assert.equal(setting.jobs.length, 0);
  setting.want(addresses(20), {}, { container: 2 });
  await setting.settle();
  assert.equal(setting.jobs.length, 1);
  setting.failure = 'unreachable';
  for (let index = 0; index < 10; index++) {
    setting.want(addresses(20), { offset: 4096 * index }, { container: 10 + index });
    await setting.settle();
  }
  assert.equal(setting.workers, 5);
  assert.equal(setting.running, 0);
});

/** A pack with regions for some addresses of the C library. */
const packFor = (pack: string, regions: Uint32Array<ArrayBuffer>, seen: Uint32Array<ArrayBuffer> = regions): Pack => {
  const { path, ...file } = code();
  const module = new WebAssembly.Module(translatedModule([[START, 1]]));
  return { file, translation: { module, regions, bytes: 1000, pack }, seen };
};

test('what an earlier visit has translated is there before a container starts', async () => {
  const setting = new Setting({}, new Map([['1234', [packFor('one', addresses(20), addresses(30)), packFor('two', addresses(10, 50))]]]));
  const { translations, jobs, loads } = setting;
  assert.equal(setting.running, 1, 'it finds out which packs there are before anybody asks');
  const worker = newWorker();
  await translations.prepare(1, 'sha256:1234');
  assert.deepEqual(translations.newsFor(worker)!.added.map(({ regions }) => regions.length), [20, 10]);
  // Another container of the image, and its start.
  await Promise.all([translations.prepare(2, 'sha256:1234'), translations.prepare(2, 'sha256:1234')]);
  assert.deepEqual(loads, ['one', 'two']);
  assert.equal(translations.newsFor(worker), undefined);
  // This program has started before they came.
  setting.want(addresses(20), {}, { had: 0 });
  await setting.settle();
  assert.equal(jobs.length, 0);
  // This one had them, and reaches something new.
  setting.want(addresses(40), {}, { had: 2 });
  await setting.settle();
  assert.deepEqual([...jobs[0].targets], [...addresses(20, 20)]);
  assert.equal(jobs[0].always, 0);
  assert.deepEqual([...jobs[0].seen].sort(), [...addresses(40), ...addresses(10, 50)].sort());
  // An image that nobody has ever used.
  await translations.prepare(3, 'sha256:5678');
  assert.equal(translations.newsFor(worker)!.added.length, 1);
  translations.close();
});

test('a pack comes back from the disk after it had to make room', async () => {
  const setting = new Setting({ maxMemory: 2 * SIZE, minAge: 0 }, new Map([['1234', [packFor('one', addresses(20))]]]));
  await setting.translations.prepare(1, '1234');
  setting.want(addresses(20), { offset: 0 });
  await setting.settle();
  assert.equal(setting.translations.count().files, 1);
  await setting.translations.prepare(1, '1234');
  assert.deepEqual(setting.loads, ['one', 'one']);
  setting.translations.close();
});

test('a container does not wait for a disk that does not answer', async () => {
  const setting = new Setting({ patience: 20 }, new Map());
  setting.duration = Infinity;
  await setting.translations.prepare(1, '1234');
  assert.equal(setting.running, 1);
  setting.translations.close();
  assert.equal(setting.running, 0);
});

test('the worker hears when there is no work, so that the translator can go', async () => {
  const setting = new Setting({ idleTime: 50 });
  setting.want(addresses(20));
  await setting.settle();
  assert.equal(setting.rests, 0);
  while (!setting.rests) await new Promise((resolve) => setTimeout(resolve, 10));
  setting.want(addresses(20), { offset: 0 });
  await setting.settle();
  assert.equal(setting.jobs.length, 2);
  assert.deepEqual([setting.workers, setting.running], [1, 1]);
  setting.translations.close();
  assert.equal(setting.running, 0);
});
