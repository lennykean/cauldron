// Uses the kernel's waiting calls from many threads at once, and interrupts them at
// random moments. If a wakeup or an event gets lost, a test stands still, and this says
// who waits for what.
//   node test/stress.mjs [--seconds=1] [--threads=8] [--rounds=2] [name...]
//
// The threads run wasm code from test/stress, as threads of one process. The kernel is
// built with the feature `checks`. This needs no browser and no emulator.
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { limitThisScript } from '../../tools/limit.ts';
import { buildKernel, startThreads } from './checks.mjs';

/** The size of `Thread` in stress/threads.h, and of one stack. */
const THREAD_SIZE = 64;
const STACK_SIZE = 65536;
/** The programs' memory in pages of 64 KB. The stacks are at its end. */
const PAGES = 128;
/**
 * What is different in each round. In a calm one, threads work in pairs, and each pair
 * has one thing to do at a time.
 */
const ROUNDS = [
  { isCalm: true, isInterrupted: false },
  { isCalm: false, isInterrupted: true },
  { isCalm: false, isInterrupted: false },
  { isCalm: true, isInterrupted: true },
];
/** How often to change the timers of the kernel at random, for the test of their queue. */
const TIMER_CHANGES = 5000;
/** How often threads linger where somebody could come in between, out of 1024 times. */
const GAPS = 200;
/** A test that makes no progress for so long stands still. */
const PATIENCE = 8000;

function imports(memory, program, shared, fail) {
  const text = (address, length) => Buffer.from(new Uint8Array(memory.buffer, address, length).slice()).toString();
  return {
    env: { memory },
    program: { memory: program },
    shared: { memory: shared },
    host: {
      now: (clock) => (clock === 0 ? Date.now() : performance.timeOrigin + performance.now()),
      random: (address, length) => new Uint8Array(memory.buffer, address, length).set(crypto.getRandomValues(new Uint8Array(length))),
      panic: (address, length) => fail(`The kernel broke: ${text(address, length)}`),
      disk: () => fail('There is no disk'),
      run_handler: () => fail('There is no handler'),
      save_memory: () => fail('Nobody saves anything'),
      set_flag: () => {},
    },
  };
}

/** An instance of a program, for one thread. */
function instantiate(file, module, program, kernel = {}) {
  const calls = (prefix) => Object.fromEntries(Object.entries(kernel)
    .filter(([name]) => name.startsWith(prefix)).map(([name, call]) => [name.slice(prefix.length), call]));
  const nothing = () => 0;
  const all = {
    env: { memory: program },
    linux_1: calls('linux_1.'),
    wosix_1: calls('wosix_1.'),
    test: {
      forget_call: kernel['check.forget_call'],
      fail: (line, one, other) => {
        throw new Error(`${file}.c:${line}: ${one}, ${other}`);
      },
    },
  };
  for (const { module: from, name } of WebAssembly.Module.imports(module)) all[from][name] ??= nothing;
  return new WebAssembly.Instance(module, all).exports;
}

function runThread(data) {
  const { kernelModule, file, module, memory, program, shared, thread, pass, stack, test, index, threads, seed } = data;
  const { isCalm } = ROUNDS[seed % ROUNDS.length];
  const fail = (text) => { throw new Error(text); };
  const kernel = new WebAssembly.Instance(kernelModule, imports(memory, program, shared, fail)).exports;
  kernel['host.attach'](thread, pass, stack);
  kernel['host.run']();
  const own = instantiate(file, module, program, kernel);
  own.__stack_pointer.value = PAGES * 65536 - index * STACK_SIZE;
  const { prepare, run, finish, check } = own;
  const tasks = {
    first: () => { own.first?.(); kernel['check.close_files'](); },
    prepare: () => prepare(test, threads, isCalm),
    run: () => run(test, index, seed),
    finish: () => finish(test),
    check: () => check(test),
    close: kernel['check.close_files'],
  };
  parentPort.on('message', (task) => {
    tasks[task]();
    parentPort.postMessage(task);
  });
  parentPort.postMessage('ready');
}

function build() {
  const folder = fileURLToPath(new URL('..', import.meta.url));
  const names = ['futex', 'files', 'signals', 'sockets'];
  mkdirSync(`${folder}/build/stress`, { recursive: true });
  const kernelModule = buildKernel();
  for (const name of names) {
    execFileSync('clang', ['--target=wasm32', '-mbulk-memory', '-matomics', '-O2', '-std=c23', '-nostdlib', '-ffreestanding',
      '-fno-builtin', '-Wall', '-Wextra', '-Werror', '-Wno-pointer-to-int-cast', '-Wno-int-to-pointer-cast', '-Wno-unused-value',
      '-Wl,--import-memory', '-Wl,--shared-memory', `-Wl,--max-memory=${PAGES * 65536}`, '-Wl,--no-entry',
      '-Wl,--export=__stack_pointer', `${folder}/test/stress/${name}.c`, '-o', `${folder}/build/stress/${name}.wasm`],
    { stdio: 'inherit' });
  }
  const read = (name) => new WebAssembly.Module(readFileSync(`${folder}/build/stress/${name}.wasm`));
  return { kernelModule, modules: Object.fromEntries(names.map((name) => [name, read(name)])) };
}

/** How much of the kernel's heap is in use. */
function usedBytes(kernel, memory) {
  const at = kernel['check.alloc'](20, 4);
  kernel['check.heap'](at);
  const used = new Uint32Array(memory.buffer, at, 5)[1];
  kernel['check.dealloc'](at, 20, 4);
  return used;
}

/** The names of the tests in a program. */
function testsOf(file, module) {
  const program = new WebAssembly.Memory({ initial: PAGES, maximum: PAGES, shared: true });
  const own = instantiate(file, module, program);
  const bytes = Buffer.from(program.buffer);
  const names = [];
  for (let at; (at = own.name(names.length)); ) names.push(bytes.toString('latin1', at, bytes.indexOf(0, at)));
  return names;
}

/** Runs one test on a new kernel. */
async function runTest({ kernelModule, module, file, name, test, threads, seconds, seed }) {
  const memory = new WebAssembly.Memory({ initial: 64, maximum: 65536, shared: true });
  const program = new WebAssembly.Memory({ initial: PAGES, maximum: PAGES, shared: true });
  const shared = new WebAssembly.Memory({ initial: 1, maximum: 16384, shared: true });
  const { isCalm, isInterrupted } = ROUNDS[seed % ROUNDS.length];
  let isStopped = false;
  const failure = Promise.withResolvers();
  const fail = (error) => failure.reject(error instanceof Error ? error : new Error(error));
  const kernel = new WebAssembly.Instance(kernelModule, imports(memory, memory, shared, fail)).exports;
  if (kernel['host.boot']() < 0) throw new Error('boot failed');
  kernel['check.set_gaps'](GAPS);
  kernel['check.timers'](TIMER_CHANGES, seed);
  // This thread also has to run the timers.
  const work = async () => {
    const bell = kernel['host.doorbell']() / 4;
    while (!isStopped) {
      kernel['host.answer']();
      const wait = Atomics.waitAsync(new Int32Array(memory.buffer), bell, 0, kernel['host.work']());
      await (wait.async ? wait.value : new Promise(setImmediate));
    }
  };
  const working = work().catch(fail);
  const own = instantiate(file, module, program, kernel);
  const starts = startThreads(kernel, memory, threads + 1);
  const workers = starts.map((start, index) => {
    const worker = new Worker(new URL(import.meta.url), {
      workerData: {
        kernelModule, module, memory, program, shared, test, index, threads, seed, file, ...start,
      },
    });
    worker.once('error', fail);
    return worker;
  });
  /** Lets a thread do something. */
  const ask = (worker, task) => {
    if (task !== 'ready') worker.postMessage(task);
    return new Promise((resolve) => worker.on('message', (done) => done === task && resolve()));
  };
  // The kernel thread cannot make calls. The last thread makes those for the test itself.
  const last = workers.at(-1);
  const others = workers.slice(0, -1);

  const words = new Uint32Array(program.buffer);
  const states = () => others.map((_, index) => {
    const start = (own.threads() + index * THREAD_SIZE) / 4;
    const [steps, , word, expected, numbers, interruptions, timeouts] = words.slice(start, start + 7);
    return { steps, word, expected, values: [...words.slice(word >>> 2, (word >>> 2) + numbers)], interruptions, timeouts };
  });
  /** A thread may sleep as long as the numbers are what it expects. */
  const mayWait = ({ word, expected, values }) => word !== 0 && values.every((value) => value === expected);
  // Interrupts somebody all the time. When the time is up, every thread has to show that
  // it goes on, or that it has a reason not to.
  const watch = async () => {
    const start = performance.now();
    let isOver = false;
    let isFinished = false;
    let before;
    let lookedAt = start;
    const ended = Promise.all(others.map((worker) => ask(worker, 'run'))).then(() => (isFinished = true));
    for (let turn = 0; !isFinished; turn++) {
      for (let i = 0; isInterrupted && i < 4; i++) kernel['check.interrupt'](starts[Math.floor(Math.random() * threads)].thread);
      await Promise.race([ended, new Promise((resolve) => (turn % 8 ? setImmediate(resolve) : setTimeout(resolve, 1)))]);
      const time = performance.now();
      if (isOver ? time - lookedAt < PATIENCE : time - start < seconds * 1000) continue;
      const now = states();
      if (!before || isOver) {
        if (isOver) throw new Error(`${name} does not end:\n${show(now)}`);
        [before, lookedAt] = [now, time];
      } else if (now.every((state, index) => state.steps !== before[index].steps || mayWait(state))) {
        [isOver, lookedAt] = [true, time];
        await ask(last, 'finish');
      } else if (time - lookedAt > PATIENCE) {
        throw new Error(`${name} stands still:\n${show(now)}`);
      }
    }
  };
  const show = (states) => states.map((state, index) => `  ${index}: ${JSON.stringify(state)}`).join('\n');
  try {
    const all = async () => {
      await Promise.all(workers.map((worker) => ask(worker, 'ready')));
      await ask(last, 'first');
      const before = usedBytes(kernel, memory);
      await ask(last, 'prepare');
      await watch();
      await ask(last, 'check');
      await ask(last, 'close');
      const lost = usedBytes(kernel, memory) - before;
      if (lost) throw new Error(`${name}: ${lost} bytes are lost`);
      // Null pointers lead to the first addresses, where wasm has ordinary memory.
      if (new Uint32Array(memory.buffer, 0, 64).some((word) => word !== 0)) throw new Error(`${name} has used a null pointer`);
    };
    await Promise.race([all(), failure.promise]);
  } finally {
    isStopped = true;
    kernel['check.ring']();
    for (const worker of workers) worker.terminate();
  }
  await working;
  const all = states();
  const sum = (field) => all.reduce((total, state) => total + state[field], 0);
  const least = Math.min(...all.map(({ steps }) => steps));
  const more = [`${sum('steps')} steps`, `at least ${least} for each`, `${sum('interruptions')} interrupted`];
  if (sum('timeouts')) more.push(`${sum('timeouts')} timeouts`);
  if (sum('timeouts') === sum('steps')) more.push(`${(Number(own.late()) / sum('steps')).toFixed(0)} us late on average`);
  console.log(`ok  ${isCalm ? 'calm  ' : 'lively'} ${name.padEnd(10)} ${more.join(', ')}`);
}

async function main() {
  limitThisScript({ megabytes: 4000, seconds: 900 });
  const args = process.argv.slice(2);
  const option = (name, otherwise) =>
    Number(args.find((arg) => arg.startsWith(`--${name}=`))?.split('=')[1] ?? otherwise);
  const chosen = args.filter((arg) => !arg.startsWith('--'));
  const { kernelModule, modules } = build();
  for (let round = 0; round < option('rounds', 2); round++) {
    for (const [file, module] of Object.entries(modules)) {
      for (const [test, name] of testsOf(file, module).entries()) {
        if (chosen.length && !chosen.includes(name)) continue;
        const [threads, seconds] = [option('threads', 8), option('seconds', 1)];
        await runTest({ kernelModule, module, file, name, test, threads, seconds, seed: option('seed', round) });
      }
    }
  }
}

if (isMainThread) {
  setInterval(() => {}, 1000); // `waitAsync` alone does not keep Node running.
  await main();
  process.exit(0);
} else {
  runThread(workerData);
}
