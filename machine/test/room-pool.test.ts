// How programs and the pool agree on room. The pool, the memories and the threads that wait are real, the browser and the
// workers are not.
import assert from 'node:assert/strict';
import { on } from 'node:events';
import { after, test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';
import { createKernelMemory, FREE, type Kernel, type Start } from '../src/kernel.ts';
import type { FromWorker, SetUp, ToWorker } from '../src/messages.ts';
import type { Platform, WorkerHandle } from '../src/platform.ts';
import { Pool } from '../src/pool.ts';
import { pagesFor, Room } from '../src/room.ts';

const GB = 2 ** 30;

/** What a thread that waits for memory says: that it asks for so many bytes, or whether it has got them. */
type Said = { missing: number; isRefused: boolean } | { has: boolean };

if (isMainThread) {
  /** A pool with so many programs, and a browser that has so much. `onAsk` runs while the pool asks it. */
  function createPool(count: number, free: number, onAsk = (_room: Room) => {}) {
    let threads!: Int32Array;
    const memories: WebAssembly.Memory[] = [];
    const answers: ((message: FromWorker) => void)[] = [];
    /** How often somebody heard that the browser has no more. */
    let refusals = 0;
    const platform = {
      startWorker: () => ({
        post: (message: ToWorker) => void (message.type === 'set-up' && (threads = message.threads)),
        listen: (handler: (message: FromWorker) => void) => void answers.push(handler),
        onError() {}, close() {}, terminate() {},
      }),
      freeMemories() {},
      canHave: (bytes: number) => {
        onAsk(new Room(threads));
        return memories.reduce((size, { buffer }) => size + buffer.byteLength, bytes) <= free;
      },
    } as unknown as Platform;
    const kernel = { host: { start_failed() {}, is_ending: () => 0 } } as unknown as Kernel;
    const setUp = { base: '', modules: { emulators: [{}] } } as unknown as SetUp;
    const events = { onMessage() {}, onNoRoom: () => void refusals++ };
    const pool = new Pool(platform, kernel, setUp, events, { spareSpaces: 0, memoryLimit: 16 * GB });
    after(() => pool.close());
    for (let number = 1; number <= count; number++) {
      pool.start({ kind: 'program', thread: number, memory: number, identity: `sh${number}`, machine: 183, container: 1 } as Start);
      memories.push(pool.memoryOf(number)!);
    }
    /** The numbers of the memories. The pool gives away the lowest ones first. */
    const ids = memories.map((_, index) => index);
    return { pool, threads, memories, ids, answers, refusals: () => refusals };
  }

  /** All programs need so many bytes at the same moment. Returns what each of them has got, and how often they asked. */
  async function enlarge(t: TestContext, { threads, memories, ids, answers }: ReturnType<typeof createPool>, bytes: number) {
    let [asked, ready] = [0, 0];
    const gate = new Int32Array(new SharedArrayBuffer(4));
    const has = await Promise.all(memories.map(async (memory, index) => {
      const pages = memory.grow(0) + pagesFor(bytes);
      const worker = new Worker(fileURLToPath(import.meta.url), { workerData: { threads, gate, memory, id: ids[index], pages } });
      t.after(() => worker.terminate());
      // Two messages can arrive together, and `once` would lose the second one.
      for await (const [said] of on(worker, 'message') as AsyncIterable<[Said | 'ready']>) {
        if (said === 'ready') {
          if (++ready === memories.length) Atomics.notify(gate, 0, Atomics.store(gate, 0, 1) && Infinity);
        } else if ('has' in said) return said.has;
        else {
          asked++;
          answers[index]!({ type: 'needs-memory', ...said });
        }
      }
    }));
    return { has, asked };
  }

  /** Runs only at the first question. */
  const firstTime = (action: (room: Room) => void) => {
    let isFirst = true;
    return (room: Room) => {
      if (isFirst) action(room);
      isFirst = false;
    };
  };

  test('a program gets a lot of memory although another one takes a little while the pool asks for it', async (t) => {
    const pool = createPool(1, 14 * GB, firstTime((room) => room.add(pagesFor(10 << 20))));
    assert.deepEqual(await enlarge(t, pool, 3 * GB), { has: [true], asked: 1 });
    assert.equal(pool.refusals(), 0);
  });

  test('the attempt of another program, which comes to nothing, does not look like a full browser', async (t) => {
    const pool = createPool(1, 14 * GB, firstTime((room) => {
      room.add(pagesFor(3 * GB));
      setImmediate(() => room.add(-pagesFor(3 * GB)));
    }));
    assert.deepEqual((await enlarge(t, pool, 3 * GB)).has, [true]);
    assert.equal(pool.refusals(), 0);
  });

  test('programs that grow at the same moment all get what they need', async (t) => {
    for (const [count, size] of [[8, 0.8 * GB], [3, 2.8 * GB], [12, 0.3 * GB]] as const) {
      const pool = createPool(count, 14 * GB);
      const { has } = await enlarge(t, pool, size);
      assert.deepEqual([has.filter(Boolean).length, pool.refusals()], [count, 0], `${count} programs`);
    }
  });

  test('the pool can count while a memory is about to grow', () => {
    const { pool, threads, memories: [memory], ids: [id] } = createPool(1, 14 * GB);
    const room = new Room(threads);
    const grow = (pages: number) => {
      if (pages) pool.room();
      return memory!.grow(pages);
    };
    assert.ok(room.enlarge({ grow } as WebAssembly.Memory, id!, memory!.grow(0) + pagesFor(GB / 2)));
    const { taken } = room;
    assert.equal(taken * 65536, pool.room().reserved, 'nothing is lost, and nothing counts twice');
  });

  test('when the browser has no more, nobody asks again and again', async (t) => {
    const pool = createPool(1, 2 * GB);
    assert.deepEqual(await enlarge(t, pool, 3 * GB), { has: [false], asked: 1 });
    assert.equal(pool.refusals(), 1);
  });

  // Minimal wasm helpers to drive the real program-worker.ts in Node worker_threads without external binaries.
  const leb = (v: number): number[] => {
    const out: number[] = [];
    for (; v > 0x7f; v >>>= 7) out.push((v & 0x7f) | 0x80);
    return [...out, v];
  };
  const sleb = (v: number): number[] => {
    const out: number[] = [];
    for (let more = true; more; ) {
      let b = v & 0x7f;
      v >>= 7;
      if ((v === 0 && (b & 0x40) === 0) || (v === -1 && (b & 0x40) !== 0)) more = false;
      else b |= 0x80;
      out.push(b);
    }
    return out;
  };
  const vec = (items: number[][]): number[] => [...leb(items.length), ...items.flat()];
  const str = (s: string): number[] => vec([...new TextEncoder().encode(s)].map((b) => [b]));
  const sec = (id: number, body: number[]): number[] => [id, ...leb(body.length), ...body];
  const I32 = 0x7f;
  const sharedMemImport = (mod: string, name: string, min: number, max: number) =>
    [...str(mod), ...str(name), 0x02, 0x03, ...leb(min), ...leb(max)];
  const fnBody = (ops: number[]) => [...leb(ops.length + 2), 0, ...ops, 0x0b];

  function stubKernelModule(): WebAssembly.Module {
    const types = [[0x60, 0, 0], [0x60, 1, I32, 0], [0x60, 3, I32, I32, I32, 0], [0x60, 0, 1, I32], [0x60, 1, I32, 1, I32], [0x60, 2, I32, I32, 1, I32]];
    const imports = [
      sharedMemImport('env', 'memory', 1, 65536),
      sharedMemImport('program', 'memory', 1, 65535),
      sharedMemImport('shared', 'memory', 1, 16384),
    ];
    const funcs: [string, number, number[]][] = [
      ['host.attach', 2, []],
      ['host.set_page_table', 1, []],
      ['host.run', 0, []],
      ['host.fork_copied', 4, [0x41, ...sleb(1)]],
      ['host.has_memory_limit', 4, [0x41, ...sleb(0)]],
      ['host.note_fork_memory', 1, []],
      ['host.note_memory_growth', 5, [0x41, ...sleb(0)]],
      ['host.set_stack_pointer', 1, []],
      ['host.stack_pointer', 3, [0x41, ...sleb(0)]],
      ['host.is_inside', 3, [0x41, ...sleb(1)]],
      ['host.stopped', 4, [0x41, ...sleb(FREE)]],
      ['linux_1.own_call', 0, []],
      ['linux_1.start_thread', 5, [0x41, ...sleb(-1)]],
    ];
    return new WebAssembly.Module(new Uint8Array([
      0, 0x61, 0x73, 0x6d, 1, 0, 0, 0,
      ...sec(1, vec(types)),
      ...sec(2, vec(imports)),
      ...sec(3, vec(funcs.map(([, type]) => [type]))),
      ...sec(7, vec(funcs.map(([name], i) => [...str(name), 0x00, ...leb(i)]))),
      ...sec(10, vec(funcs.map(([, , ops]) => fnBody(ops)))),
    ]));
  }

  /**
   * Minimal emulator for real program-worker threads:
   * - shared[0] == 1: `start()` signals shared[1]=1 and waits until shared[0]==0.
   * - shared[2] == 1: `forked()` signals shared[3]=1 and waits until shared[2]==0.
   */
  function stubEmulatorModule(): WebAssembly.Module {
    const types = [[0x60, 0, 0], [0x60, 1, I32, 0], [0x60, 0, 1, I32], [0x60, 1, I32, 1, I32], [0x60, 2, I32, I32, 1, I32]];
    const imports = [sharedMemImport('env', 'memory', 1, 65535), sharedMemImport('env', 'shared', 1, 16384)];
    const waitWhile = (flagByte: number, readyByte: number) => [
      0x41, flagByte, 0xfe, 0x10, 0x42, 0x01, 0x00,
      0x04, 0x40,
      0x41, readyByte, 0x41, 1, 0xfe, 0x17, 0x42, 0x01, 0x00,
      0x03, 0x40,
      0x41, flagByte, 0x41, 1, 0x42, ...sleb(5_000_000), 0xfe, 0x01, 0x42, 0x01, 0x00,
      0x1a,
      0x41, flagByte, 0xfe, 0x10, 0x42, 0x01, 0x00,
      0x0d, 0,
      0x0b,
      0x0b,
      0x00,
    ];
    const rangesOps = [
      0x20, 0, 0x41, ...sleb(65536), 0x36, 0x02, 0x00,
      0x20, 0, 0x41, ...sleb(4096), 0x36, 0x02, 0x04,
      0x41, ...sleb(1),
    ];
    const funcs: [string, number, number[]][] = [
      ['pages', 2, [0x41, ...sleb(0)]],
      ['counters', 2, [0x41, ...sleb(0)]],
      ['file_parts', 4, [0x41, ...sleb(0)]],
      ['ranges', 4, rangesOps],
      ['start', 0, waitWhile(0, 4)],
      ['forked', 1, waitWhile(8, 12)],
      ['resume', 1, [0x00]],
      ['trapped', 3, [0x41, ...sleb(0)]],
    ];
    return new WebAssembly.Module(new Uint8Array([
      0, 0x61, 0x73, 0x6d, 1, 0, 0, 0,
      ...sec(1, vec(types)),
      ...sec(2, vec(imports)),
      ...sec(3, vec(funcs.map(([, type]) => [type]))),
      ...sec(4, vec([[0x70, 0x00, 0x01]])),
      ...sec(7, vec([...funcs.map(([name], i) => [...str(name), 0x00, ...leb(i)]), [...str('table'), 0x01, 0x00]])),
      ...sec(10, vec(funcs.map(([, , ops]) => fnBody(ops)))),
    ]));
  }

  setFlagsFromString('--expose_gc');
  const runGC = runInNewContext('gc') as () => void;

  function createRealWorkerPool(t: TestContext, options: Partial<import('../src/pool.ts').PoolOptions> = {}) {
    const boot = `const { script } = require('node:worker_threads').workerData; import(script);`;
    const base = new URL('../src/platform-node.ts', import.meta.url).href;
    const workers: { worker: Worker; terminated: boolean }[] = [];
    const askedToLeave: { thread: number; pause: number }[] = [];
    const failed: number[] = [];
    let parentMemorySends = 0;
    let sharedBuf!: ArrayBufferLike;
    const platform = {
      name: 'node',
      base,
      startWorker(script: string, { name = script, base: from = base } = {}): WorkerHandle {
        const entry = {
          worker: new Worker(boot, { eval: true, name, workerData: { script: new URL(`./${script}.ts`, from).href } }),
          terminated: false,
        };
        workers.push(entry);
        return {
          post: (message: ToWorker, transfer = []) => {
            if (message.type === 'start') {
              if (message.space.memories?.shared) sharedBuf = message.space.memories.shared.buffer;
              if (message.parent?.memories) parentMemorySends++;
            }
            entry.worker.postMessage(message, transfer as never);
          },
          listen: (handler) => {
            entry.worker.removeAllListeners('message');
            entry.worker.on('message', (message: FromWorker) => handler(message));
          },
          close: () => {},
          onError: (handler) => entry.worker.on('error', (error) => handler(error instanceof Error ? error : new Error(String(error)))),
          terminate: () => {
            entry.terminated = true;
            void entry.worker.terminate();
          },
        };
      },
      freeMemories: () => runGC(),
      log() {},
    } as unknown as Platform;
    const kernel = {
      host: {
        start_failed: (thread: number) => failed.push(thread),
        is_ending: () => 0,
        ask_to_leave: (thread: number, _pass: number, pause: number) => askedToLeave.push({ thread, pause }),
      },
    } as unknown as Kernel;
    const setUp: Omit<SetUp, 'type' | 'threads'> = {
      base,
      modules: { kernel: stubKernelModule(), emulators: [stubEmulatorModule()] },
      memory: createKernelMemory(),
      started: performance.now(),
      options: {
        strace: false, traceJit: false, stats: false, watchBroken: false, checkMoments: false, losesSleepers: false, breaksAt: Infinity,
      },
    };
    const pool = new Pool(platform, kernel, setUp, { onMessage() {} }, { spareSpaces: 0, spareWorkers: 0, idleTime: 60_000, maxIdleSpaces: 16, ...options });
    t.after(() => pool.close());
    return { pool, workers, askedToLeave, failed, parentMemorySends: () => parentMemorySends, shared: () => new Int32Array(sharedBuf) };
  }

  async function waitFor(check: () => boolean, label: string): Promise<void> {
    const end = Date.now() + 10_000;
    while (!check()) {
      if (Date.now() > end) throw new Error(`Timed out waiting for ${label}`);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }

  const startOf = (fields: Partial<Start>): Start =>
    ({ kind: 'program', thread: 1, memory: 1, identity: 'big', machine: 183, container: 1, pass: 1, stack: 0, programEnd: 0, ranges: 0, count: 0, ...fields }) as Start;

  test('a real worker still computing after fork keeps its dead parent in the room count under memory pressure until it exits', async (t) => {
    const MB = 2 ** 20;
    // Pool limit = 420 MB (840 MB / 2): holds parent (~192 MB) + child (~128 MB) + kernel/workers (~56 MB), NOT a third process (~128 MB) while dead parent is held.
    const { pool, workers, askedToLeave, failed, parentMemorySends, shared } = createRealWorkerPool(t, { memoryLimit: 840 * MB, patience: 150, browserPatience: 150 });
    pool.start(startOf({ thread: 99, memory: 99, identity: 'init' }));
    await waitFor(() => pool.count().idleSpaces === 1, 'warmup');
    const flags = shared();
    t.after(() => { Atomics.store(flags, 0, 0); Atomics.store(flags, 2, 0); });

    // 1. Start large parent (152 MB) and keep it running.
    Atomics.store(flags, 0, 1);
    Atomics.store(flags, 1, 0);
    pool.start(startOf({ thread: 1, memory: 1, identity: 'big' }));
    await waitFor(() => Atomics.load(flags, 1) === 1, 'parent running');
    let parentCollected = false;
    const watch = new FinalizationRegistry(() => { parentCollected = true; });
    const parentBytes = (() => {
      const memory = pool.memoryOf(1)!;
      memory.grow(1024);
      new Uint32Array(memory.buffer, 4096, 2).set([65536, 4096]);
      watch.register(memory, 'parent');
      return memory.buffer.byteLength;
    })();

    // 2. Two quick sequential forks from the same live parent reuse cached parent memory (parent.memories sent only once).
    pool.start(startOf({ kind: 'fork', thread: 10, memory: 10, parent: 1, identity: 'big', ranges: 4096, count: 1 }));
    await waitFor(() => pool.memoryOf(10) === undefined && pool.count().idleWorkers === 1, 'first quick fork');
    pool.start(startOf({ kind: 'fork', thread: 11, memory: 11, parent: 1, identity: 'big', ranges: 4096, count: 1 }));
    await waitFor(() => pool.memoryOf(11) === undefined && pool.count().idleWorkers === 1, 'second quick fork');
    assert.equal(parentMemorySends(), 1, 'repeated forks from the same live parent send parent memories only once');

    // 3. Fork a child that stays computing uninterrupted (flags[2]=1) while parent ends.
    Atomics.store(flags, 2, 1);
    Atomics.store(flags, 3, 0);
    pool.start(startOf({ kind: 'fork', thread: 2, memory: 2, parent: 1, identity: 'big', ranges: 4096, count: 1 }));
    await waitFor(() => Atomics.load(flags, 3) === 1, 'child computing');
    assert.equal(parentMemorySends(), 1, 'third fork in same worker still reuses cached parent');

    const beforeStop = pool.room().reserved;
    pool.stop(1);
    assert.deepEqual(askedToLeave, [{ thread: 2, pause: 2000 }], 'computing child worker is asked to leave');
    assert.equal(workers[1]!.terminated, false);
    for (let i = 0; i < 20 && !parentCollected; i++) {
      runGC();
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
    assert.ok(parentCollected, 'pool thread FinalizationRegistry fired');
    // Parent memory MUST still count because worker #2 still holds it in its V8 isolate!
    assert.equal(pool.count().memories, 2);
    assert.ok(pool.room().reserved >= beforeStop - 12 * MB, 'dead parent still counts while child worker runs');

    // 4. Under memory pressure while child keeps computing, a third process must not slip past the limit.
    pool.start(startOf({ thread: 3, memory: 3, identity: 'other' }));
    await waitFor(() => failed.includes(3), 'third process fails with NoRoom while dead parent is held');
    assert.ok(askedToLeave.some((ask) => ask.thread === 2 && ask.pause === 500), 'memory pressure nudges stale worker with shorter pause');
    assert.equal(pool.count().memories, 2);

    // 5. Let child finish -> stale worker terminates -> count drops by parentBytes -> new process now starts cleanly!
    const beforeChildEnd = pool.room().reserved;
    Atomics.store(flags, 2, 0);
    await waitFor(() => workers[1]!.terminated, 'stale child worker terminated');
    assert.equal(pool.count().memories, 1);
    assert.ok(beforeChildEnd - pool.room().reserved >= parentBytes, 'room count drops once holding worker exits');
    Atomics.store(flags, 0, 0);
    pool.start(startOf({ thread: 4, memory: 4, identity: 'other' }));
    await waitFor(() => pool.count().idleSpaces === 1 && pool.memoryOf(4) === undefined && pool.count().startedThreads === 6, 'new process runs after dead parent released');
  });
} else {
  const { threads, gate, memory, id, pages } = workerData as { threads: Int32Array; gate: Int32Array; memory: WebAssembly.Memory; id: number; pages: number };
  const say = (said: Said) => parentPort!.postMessage(said);
  const room = new Room(threads, (missing, isRefused) => say({ missing, isRefused }));
  parentPort!.postMessage('ready');
  Atomics.wait(gate, 0, 0);
  say({ has: room.enlarge(memory, id, pages) });
}
