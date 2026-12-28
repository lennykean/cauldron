// Tests the kernel's heap: several threads allocate, check and release blocks of
// all sizes at the same time, also blocks that another thread allocated. Before that,
// they test the locks, which everything here depends on.
//   node test/heap.mjs [seconds]
//
// It builds the kernel with the feature `checks`, and needs no browser.
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { limitThisScript } from '../../tools/limit.ts';
import { buildKernel, instantiate, startThreads } from './checks.mjs';

const THREADS = 8;
/** Places where a thread leaves a block for another one: address, size, alignment, seed. */
const PLACES = 256;
/** How often each thread takes the same lock, and how often it lingers, out of 1024 times. */
const LOCKS = 5000;
const GAPS = 100;

const check = (condition, text) => {
  if (!condition) throw new Error(text);
};

function statistics(kernel, memory) {
  const at = kernel['check.alloc'](20, 4);
  kernel['check.heap'](at);
  const [size, used, peak, free, failures] = new Uint32Array(memory.buffer, at, 5).slice();
  kernel['check.dealloc'](at, 20, 4);
  return { size, used: used - 32, peak, free, failures };
}

/** Random numbers that can be repeated. */
function randomFrom(seed) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return (t ^ (t >>> 14)) >>> 0;
  };
}

/** Mostly small sizes, sometimes megabytes. */
function randomSize(random) {
  const kind = random() % 100;
  if (kind < 50) return 1 + (random() % 256);
  if (kind < 80) return 1 + (random() % 4096);
  if (kind < 90) return 4096;
  if (kind < 99) return 1 + (random() % (256 << 10));
  return 1 + (random() % (9 << 20));
}

const ALIGNMENTS = [1, 2, 4, 8, 16, 32, 64, 256, 1024, 4096, 8192, 65536];

function runThread({ module, memory, shared, thread, pass, stack, seed, seconds }) {
  const kernel = instantiate(module, memory);
  kernel['host.attach'](thread, pass, stack);
  check(kernel['check.lock'](LOCKS) === 0, 'a lock did not keep other threads out');
  kernel['check.set_gaps'](0);
  const random = randomFrom(seed);
  const places = new Int32Array(shared);
  // The buffer of a memory that has grown is a new object.
  const words = () => new Uint32Array(memory.buffer);
  const mark = (block) => {
    const view = words();
    // Every word of small blocks, and some of large ones.
    const step = block.size > 8192 ? 511 : 1;
    for (let at = 0; at + 4 <= block.size; at += 4 * step) view[(block.address + at) >>> 2] = block.seed + at;
    if (block.size >= 4) view[(block.address + (block.size & ~3) - 4) >>> 2] = block.seed ^ 0x5a5a5a5a;
  };
  const verify = (block, size = block.size) => {
    const view = words();
    const step = block.size > 8192 ? 511 : 1;
    const last = (block.size & ~3) - 4;
    for (let at = 0; at + 4 <= size; at += 4 * step) {
      if (at === last) continue;
      const found = view[(block.address + at) >>> 2];
      check(found === (block.seed + at) >>> 0, `block of ${block.size} at ${block.address}: ${found} at ${at}`);
    }
  };
  const allocate = () => {
    const size = randomSize(random);
    const align = random() % 4 ? 4 : ALIGNMENTS[random() % ALIGNMENTS.length];
    const zeroed = random() % 4 === 0;
    const address = kernel[zeroed ? 'check.alloc_zeroed' : 'check.alloc'](size, align) >>> 0;
    check(address, `no memory for ${size} bytes`);
    check(address % align === 0, `${size} bytes at ${address}, not aligned to ${align}`);
    if (size >= 4096) check(address % 4096 === 0, `a large block at ${address}`);
    if (zeroed) {
      const bytes = new Uint8Array(memory.buffer, address, size);
      for (let at = 0; at < size; at += size > 65536 ? 97 : 1) check(bytes[at] === 0, `${size} bytes are not zero`);
    }
    const block = { address, size, align, seed: random() & 0x3fffffff };
    mark(block);
    return block;
  };
  const release = (block) => {
    verify(block);
    kernel['check.dealloc'](block.address, block.size, block.align);
  };
  const resize = (block) => {
    const size = randomSize(random);
    const address = kernel['check.realloc'](block.address, block.size, block.align, size) >>> 0;
    check(address && address % block.align === 0, `realloc returned ${address}`);
    verify({ ...block, address }, Math.min(size, block.size));
    const resized = { ...block, address, size };
    mark(resized);
    return resized;
  };
  /** Leaves a block for others, and takes what was there. */
  const swap = (block) => {
    const place = 5 * (random() % PLACES);
    while (Atomics.compareExchange(places, place, 0, 1) !== 0);
    const found = places.slice(place + 1, place + 5);
    places.set([block.address, block.size, block.align, block.seed], place + 1);
    Atomics.store(places, place, 0);
    const [address, size, align, seed] = found;
    return address ? { address: address >>> 0, size, align, seed } : null;
  };

  const blocks = [];
  let large = 0;
  let steps = 0;
  const end = Date.now() + 1000 * seconds;
  while (steps % 256 || Date.now() < end) {
    steps++;
    // Every now and then, most of the blocks go away.
    const limit = steps % 200_000 < 100_000 ? 2000 : 50;
    const index = random() % (blocks.length || 1);
    const action = random() % 10;
    if (blocks.length === 0 || (action < 5 && blocks.length < limit && large < 64 << 20)) {
      const block = allocate();
      large += block.size;
      blocks.push(block);
    } else if (action < 7) {
      const found = swap(blocks[index]);
      large -= blocks[index].size;
      if (found) large += found.size;
      if (found) blocks[index] = found;
      else blocks.splice(index, 1);
    } else if (action === 7) {
      large -= blocks[index].size;
      blocks[index] = resize(blocks[index]);
      large += blocks[index].size;
    } else {
      large -= blocks[index].size;
      release(blocks[index]);
      blocks[index] = blocks.at(-1);
      blocks.pop();
    }
  }
  blocks.forEach(release);
  parentPort.postMessage(steps);
}

async function main() {
  limitThisScript({ megabytes: 3000, seconds: 300 });
  const seconds = Number(process.argv[2] ?? 3);
  const module = buildKernel();
  const memory = new WebAssembly.Memory({ initial: 64, maximum: 65536, shared: true });
  const kernel = instantiate(module, memory);
  check(kernel['host.boot']() === 0, 'boot failed');
  const threads = startThreads(kernel, memory, THREADS);
  const shared = new SharedArrayBuffer(PLACES * 5 * 4);
  const before = statistics(kernel, memory);
  for (let round = 0; round < 3; round++) {
    kernel['check.set_gaps'](GAPS);
    const started = Date.now();
    const steps = await Promise.all(threads.map((thread, index) => new Promise((resolve, reject) => {
      const worker = new Worker(new URL(import.meta.url), {
        workerData: { module, memory, shared, seed: 1000 * round + index, seconds, ...thread },
      });
      worker.once('message', resolve);
      worker.once('error', reject);
    })));
    // What is still in the places belongs to nobody any more.
    const places = new Int32Array(shared);
    for (let place = 0; place < PLACES; place++) {
      const [address, size, align] = places.subarray(5 * place + 1);
      if (address) kernel['check.dealloc'](address, size, align);
    }
    places.fill(0);
    const { size, used, peak, free, failures } = statistics(kernel, memory);
    const perSecond = steps.reduce((sum, count) => sum + count, 0) / (Date.now() - started) / 1000;
    const megabytes = (bytes) => `${(bytes / (1 << 20)).toFixed(1)} MB`;
    console.log(`round ${round}: ${perSecond.toFixed(1)} million steps/s with ${THREADS} threads; heap ` +
      `${megabytes(size)}, peak ${megabytes(peak)}, free ${megabytes(free)}`);
    check(used === before.used, `${used - before.used} bytes are lost`);
    check(failures === 0, `${failures} failures`);
    // Only what the caches and one empty slab for each size hold on to may be missing.
    check(size - free < 24 << 20, `only ${megabytes(free)} of ${megabytes(size)} are free again`);
  }
  // One block of almost everything that is free: neighbours were joined again.
  const { free } = statistics(kernel, memory);
  const block = kernel['check.alloc'](Math.floor(free / 2), 4096);
  check(block, 'no large block');
  kernel['check.dealloc'](block, Math.floor(free / 2), 4096);
  check(kernel['host.allocate'](0xf0000000) === 0, 'more memory than there is');
  check(statistics(kernel, memory).failures === 1, 'the failure was not counted');
  console.log('ok');
}

if (isMainThread) await main();
else runThread(workerData);
