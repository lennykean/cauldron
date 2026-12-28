// One thread of an emulated program, for mock-kernel.mjs. It has an instance of the emulator,
// and sends each call to the main thread, which is the kernel.
import { writeSync } from 'node:fs';
import { parentPort, workerData } from 'node:worker_threads';
import { CodeLibrary } from '../../machine/src/code.ts';
import { Jit } from '../../machine/src/jit.ts';

const { module, memory, shared, reply, entry, cpu, library } = workerData;
const state = new Int32Array(reply, 0, 1);
const value = new BigInt64Array(reply, 8, 1);

/** Thrown when the thread is over. */
const ended = new Error('The thread has ended');

function ask(name, args) {
  Atomics.store(state, 0, 0);
  parentPort.postMessage([name, args]);
  Atomics.wait(state, 0, 0);
  if (Atomics.load(state, 0) === 2) throw ended;
  return value[0];
}

const EXIT_GROUP = 94;

/** For STATS=1: what the thread has done. The process ends right after this, so it writes at once. */
function showStats() {
  const [interpreted, regions, lookups] = new BigUint64Array(memory.buffer, exports.counters() >>> 0, 3);
  const { modules, bytes, time, reused } = jit.takeCounts();
  const { user, system } = process.threadCpuUsage();
  writeSync(2, `interpreted ${interpreted} times, looked up ${lookups} addresses, translated ${regions} regions in ` +
    `${modules} modules with ${bytes >> 10} KB, compiled for ${time.toFixed(0)} ms, reused ${reused} modules\n` +
    `CPU time of the thread: ${((user + system) / 1000).toFixed(0)} ms\n`);
}

const special = (name) => (...args) => Number(ask(name, args));
const names = ['attach', 'check_in', 'take_signal', 'take_request', 'answer', 'fault', 'exec_info', 'is_secure', 'program_fd', 'file_id', 'file_path', 'start_thread',
  'exit_thread', 'hold_others', 'fork', 'vfork', 'poke', 'shared_map', 'shared_unmap', 'stop_at_call'];
/** The program's calls, and those that the emulator makes for itself. */
function call(number, ...args) {
  if (number === EXIT_GROUP && process.env.STATS) showStats();
  return ask('call', [number, ...args]);
}
/** There is always room here. */
function enlarge(needed) {
  const missing = needed - memory.grow(0);
  if (missing > 0) memory.grow(missing);
  return 1;
}
const jit = new Jit({
  memory, shared, library: new CodeLibrary(library),
  onError: (text) => parentPort.postMessage(['crash', [text]]),
});
const { exports } = new WebAssembly.Instance(module, {
  env: { memory, shared },
  linux_1: {
    call,
    reserve_memory: () => 0, // The mock kernel has no container memory limit.
    ...Object.fromEntries(names.map((name) => [name, special(name)])),
  },
  host: { log: special('log'), trace: special('trace'), call, enlarge },
  // JIT=0 runs everything in the interpreter, to see whether a problem is in translated code.
  jit: process.env.JIT === '0' ? { ...jit.imports, install: () => 2, find: () => 0 } : jit.imports,
});
jit.attach(exports);

/** The signal for a trap in wasm code, or 0 if the emulator itself is broken. */
function signalFor({ message }) {
  if (/out of bounds/.test(message)) return 11;
  if (/unaligned/.test(message)) return 7;
  return 0;
}

let next = () => exports[entry](cpu);
for (;;) {
  try {
    next();
    throw new Error(`${entry} has returned`);
  } catch (error) {
    if (error === ended) break;
    const signal = error instanceof WebAssembly.RuntimeError ? signalFor(error) : 0;
    // TRAPS=1 shows where an access has failed.
    if (process.env.TRAPS) writeSync(2, `${error.stack}\n`);
    if (!signal) {
      parentPort.postMessage(['crash', [error.stack]]);
      break;
    }
    try {
      const again = exports.trapped(signal);
      next = () => exports.resume(again);
    } catch (second) {
      if (second !== ended) parentPort.postMessage(['crash', [`${error.stack}\nand then ${second.stack}`]]);
      break;
    }
  }
}
parentPort.postMessage(['left', []]);
