// A worker that runs the threads of programs, one after the other.
//
// JavaScript only sets things up. While a program runs, its calls go straight from
// the emulator's wasm code to the kernel's, on this same thread. That also means
// that this worker hears nothing until the thread has ended.
//
// The instances of the kernel and the emulator belong to the memory of one
// process, which stays the same for as long as possible. So usually everything is
// there already when a new program starts, even its translated code.

import { platform } from '#platform';
import { type Copied, copyOut, putBack, readFileParts, type Rest } from './asleep.ts';
import { CodeLibrary } from './code.ts';
import { countEmulated, countWasm, forgetWasted } from './count-memory.ts';
import { Jit } from './jit.ts';
import {
  commonImports,
  emulatorFor,
  EMULATORS,
  FREE,
  hasMemoryBehind,
  HELD,
  Kernel,
  LEAVE,
  PAGE,
  PROGRAM,
  readStart,
  REPORT,
  type HostImports,
  SHARED_START,
  sizeFor,
  type Start,
  START_SIZE,
  X86_64,
} from './kernel.ts';
import {
  Cleaner,
  copyRanges,
  endOf,
  firstDifference,
  loadParts,
  readRanges,
  type Ranges,
  saveParts,
  sizeOf,
} from './memory.ts';
import {
  BROKEN,
  type FromWorker,
  type Memories,
  type MemoryImage,
  type SetUp,
  type SpaceMessage,
  type ThreadCounts,
  type ToWorker,
} from './messages.ts';
import { pagesFor, Room } from './room.ts';
import type { Tracee, Tracer } from './strace.ts';
import type { Translation, TranslationNews } from './translations.ts';
import { compileProgram, initialSize, readProgram, START_FUNCTION, type WasmProgram } from './wasm-program.ts';

const SIGILL = 4;
const SIGABRT = 6;
const SIGBUS = 7;
const SIGFPE = 8;
const SIGKILL = 9;
const SIGSEGV = 11;

/** The longest text that the emulator can log. */
const MAX_LOG = 65_536;

/** Below the first address that programs use, the memory says where its emulator begins. */
const PLACE = 16;
/** The emulator writes the list of ranges there too. */
const LIST = 1024;
const LIST_LIMIT = (65_536 - LIST) / 8;

/**
 * More than this is not worth clearing. Node makes 256 MB writable for its generated code, and uses a few of
 * them. Clearing the others would even give them their RAM. A new memory takes less time.
 */
const MAX_TO_CLEAR = 64 << 20;

/** The same place for what is as in a file, which takes 24 bytes each. The emulator's stack can be behind that. */
const FILES_LIMIT = Math.floor(32_768 / 24);

/** How many compiled wasm programs a worker keeps. */
const PROGRAMS_TO_KEEP = 16;

const post = (message: FromWorker, transfer?: Transferable[]) => platform.parent.post(message, transfer);

/** What the emulator exports. */
interface Emulator {
  start(): void;
  resume(cpu: number): void;
  forked(cpu: number): void;
  trapped(signal: number): number;
  ranges(to: number, limit: number): number;
  file_parts(to: number, limit: number): number;
  counters(): number;
  pages(): number;
}

/** An emulator, with the table for the code that it translates. */
interface EmulatorInstance {
  exports: Emulator;
  jit: Jit;
}

let setUp: SetUp;
let common: HostImports;
let Trace: typeof Tracer | undefined;
let space: Space | undefined;
/** Everything that was ever sent to this worker, by the numbers of the spaces. */
const known = new Map<number, Memories>();
const wasmPrograms = new Map<string, WasmProgram>();
/** What the translator outside of all programs has made, by the names of the code. */
const translations = new Map<string, Translation[]>();

/** The memory of a process, with the instances that belong to it. */
class Space {
  readonly id: number;
  readonly memories: Memories;
  readonly memory: WebAssembly.Memory;
  readonly kernel: Kernel;
  readonly cleaner: Cleaner;
  /** The container whose process currently runs in this memory. */
  container = 0;
  /** Its process could not go on, so nobody knows what is still in the memory: it has slept and did not get everything back, or its emulator broke. */
  isLost = false;
  /** The function of a wasm program that runs its signal handlers. */
  runHandler: ((...details: number[]) => void) | undefined;
  /** In the order of `EMULATORS`. Most workers only have one. */
  readonly #emulators: (EmulatorInstance | undefined)[] = [];
  /**
   * Where the kernel's stack ends while the program runs. In a signal handler, that is further down,
   * because the kernel has called it.
   */
  #stack = 0;

  constructor(id: number, memories: Memories) {
    this.id = id;
    this.memories = memories;
    this.memory = memories.memory;
    this.cleaner = new Cleaner(this.memory);
    const { modules, memory: kernel } = setUp;
    this.kernel = new Kernel(modules.kernel, { kernel, program: this.memory, shared: memories.shared }, {
      ...common,
      run_handler: (...details) => this.#handleSignal(details),
      save_memory: () => this.#save(),
    });
  }

  /** From now on, this worker runs a thread. */
  attach({ thread, pass, stack, container }: Start): void {
    this.container = container;
    this.kernel.host.attach(thread, pass, stack);
    this.#stack = stack;
  }

  #handleSignal(details: number[]): void {
    const { host } = this.kernel;
    const before = this.#stack;
    this.#stack = host.stack_pointer();
    try {
      this.runHandler!(...details);
    } catch (error) {
      // The program ended, or it jumped out of the handler. The jump also skips the kernel's functions
      // between here and the program, so what they had on the stack has to go.
      host.set_stack_pointer(before);
      throw error;
    } finally {
      this.#stack = before;
    }
  }

  /** Creates everything that a program will need. Memories for programs in wasm are smaller. */
  prepare(): void {
    const isForEmulator = this.memory.buffer.byteLength >= sizeFor(0);
    if (setUp.modules.emulators.length && isForEmulator) this.#use(0);
  }

  /** The emulator of the program that is in the memory. */
  get emulator(): EmulatorInstance {
    return this.emulatorOf(this.memories);
  }

  /** The same one as for the program in that memory. If there is none, the emulator that nearly all have. */
  emulatorOf({ memory }: Memories): EmulatorInstance {
    const [base] = new Uint32Array(memory.buffer, PLACE, 1);
    return this.#use(Math.max(EMULATORS.findIndex((emulator) => emulator.base === base), 0));
  }

  /** The emulator for a new program. If it reaches up into all of them, the last one says so. */
  emulatorFor({ programEnd }: Start): EmulatorInstance {
    return this.#use(emulatorFor(programEnd));
  }

  #use(index: number): EmulatorInstance {
    const emulator = (this.#emulators[index] ??= this.#createEmulator(index));
    this.kernel.host.set_page_table(emulator.exports.pages());
    return emulator;
  }

  #createEmulator(index: number): EmulatorInstance {
    const { modules, options, threads } = setUp;
    const { breaksAt } = options;
    const module = modules.emulators[index];
    if (!module) throw new Error('There is no emulator. Build it with: node cpu/build.mjs');
    const { id, memories: { memory, shared, code } } = this;
    growPatiently(memory, id, sizeFor(index));
    const jit = new Jit({
      memory,
      shared,
      library: new CodeLibrary(code),
      translations,
      onWanted: () => sayWhatIsWanted(jit, false),
      onAdded: (module) => post({ type: 'added', container: current!.container, module }),
      onError: (text) => log(text),
      onInstall: options.traceJit ? traceInstall : undefined,
    });
    const linux = this.kernel.imports('linux_1') as Record<string, Function>;
    const { own_call: ownCall, start_thread: startThread } = linux;
    linux.start_thread = (cpu: number, tidAddress: number): number => {
      // Count the new thread at once. This one could end before the other begins, and
      // must not think that it was the last one.
      Atomics.add(threads, id, 1);
      const tid = startThread(cpu, tidAddress);
      if (tid < 0) Atomics.sub(threads, id, 1);
      return tid;
    };
    let trace = (_number: number, _args: number, _result: bigint) => {};
    if (Trace) {
      const tracer = new Trace(new CurrentThread(this.memories), (event) => post({ type: 'trace', event }));
      tracer.watch(linux);
      trace = (number, args, result) =>
        tracer.report(number, [...new BigInt64Array(memory.buffer, args >>> 0, 6)], result);
    }
    const { exports } = new WebAssembly.Instance(module, {
      env: { memory, shared },
      linux_1: linux as WebAssembly.ModuleImports,
      jit: jit.imports,
      host: {
        log: (text: number, length: number) =>
          log(new TextDecoder().decode(new Uint8Array(memory.buffer, text >>> 0, Math.min(length >>> 0, MAX_LOG)).slice())),
        enlarge: (needed: number, good: number) => {
          if (needed * PAGE >= breaksAt) throw new Error('This is a test');
          const before = memory.grow(0);
          const ok = enlarge(memory, id, needed, good);
          if (ok && memory.grow(0) > before && this.container) {
            this.kernel.host.note_memory_growth(this.container, memory.grow(0) * PAGE);
          }
          return Number(ok);
        },
        trace,
        // The program did not make these calls, so nobody shows them, and the kernel does
        // not ask whether the program may use these addresses.
        call: ownCall as (...args: never[]) => unknown,
      },
    });
    jit.attach(exports);
    return { exports: exports as unknown as Emulator, jit };
  }

  /** The parts of the memory that the emulated program uses. Everything else is zero. */
  #usedParts(): Ranges {
    const all = Uint32Array.of(0, this.memory.buffer.byteLength);
    const count = this.emulator.exports.ranges(LIST, LIST_LIMIT);
    if (count > LIST_LIMIT) return all;
    const parts = readRanges(this.memory, LIST, count);
    this.cleaner.clear(Uint32Array.of(LIST, 8 * count));
    // A hostile program can write into its emulator's data until they overlap.
    return sizeOf(parts) > sizeOf(all) ? all : parts;
  }

  /**
   * Clears what the last program used, and returns how many bytes that were. If `isBroken`, nobody can use the
   * memory again: there is too much to clear, the program has damaged its emulator's data, or it had high
   * addresses, which the next one would have too.
   */
  clean(isEmulated: boolean): { used: number; isBroken: boolean } {
    try {
      const parts = isEmulated ? this.#usedParts() : Uint32Array.of(0, this.memory.buffer.byteLength);
      const used = sizeOf(parts);
      if (used > MAX_TO_CLEAR || hasMemoryBehind(this.memory)) return { used, isBroken: true };
      this.cleaner.clear(parts);
      return { used, isBroken: false };
    } catch {
      return { used: 0, isBroken: true };
    }
  }

  /** For a process that is about to sleep, see asleep.ts. Returns null if it cannot. */
  copy(): Copied | null {
    try {
      const used = this.#usedParts();
      const count = this.emulator.exports.file_parts(LIST, FILES_LIMIT);
      const files = readFileParts(this.memory, LIST, count);
      this.cleaner.clear(Uint32Array.of(LIST, 65_536 - LIST));
      const complete = setUp.options.checkMoments ? saveParts(this.memory, used) : undefined;
      return { ...copyOut(this.memory, used, files), complete };
    } catch (error) {
      log(`A process cannot sleep: ${(error as Error).message}`);
      return null;
    }
  }

  /**
   * Puts back what is left of a process that has slept. This worker is in the kernel, for one of its threads. If it
   * returns false, something is missing. Then no instruction of the program may run again: it could write that down.
   */
  wake(rest: Rest): boolean {
    try {
      if (setUp.options.losesSleepers) throw new Error('This is a test');
      putBack(this.kernel, this.memory, rest);
    } catch (error) {
      this.isLost = true;
      post({ type: 'lost', reason: (error as Error).message });
      return false;
    }
    if (rest.complete) this.#check(rest.complete);
    forgetWasted(this.memory);
    post({ type: 'awake' });
    return true;
  }

  /** Copies everything of the program, which rests in the kernel. */
  #save(): void {
    const { container, memory } = current!;
    try {
      const image = saveParts(this.memory, this.#usedParts());
      this.#check(image);
      post({ type: 'saved', container, memory, image });
    } catch (error) {
      post({ type: 'saved', container, memory, error: who() + (error as Error).message });
    }
  }

  /** Puts a saved program there, or nothing. Returns the same as `clean`. */
  load(image: MemoryImage | null, isUsed: boolean): { used: number; isBroken: boolean } {
    const before = isUsed ? this.clean(true) : { used: 0, isBroken: false };
    if (before.isBroken) return before;
    try {
      if (image) loadParts(this.memory, image);
    } catch (error) {
      log(`Cannot put back the memory of a process: ${(error as Error).message}`);
      return { ...before, isBroken: true };
    }
    this.#check(image ?? { size: 0, parts: new Uint32Array(), contents: new SharedArrayBuffer(0) });
    return before;
  }

  /** For tests. This takes much longer than the copy. */
  #check(image: MemoryImage): void {
    const address = setUp.options.checkMoments ? firstDifference(this.memory, image) : null;
    if (address === null) return;
    post({ type: 'panic', text: `${who()}The memory of a process and its copy are not the same at 0x${address.toString(16)}` });
  }
}

/** The thread that this worker runs. */
let current: Start | undefined;

/** Names the thread, as in `[1:23/24]`: the container, the process and the thread. */
function who(): string {
  if (!current) return '';
  const { container, pid, tid } = current;
  return `[${container}:${pid}${tid === pid ? '' : `/${tid}`}] `;
}

const log = (text: string) => post({ type: 'log', text: who() + text });

/** What --strace has to know about the thread that this worker runs. */
class CurrentThread implements Tracee {
  readonly memory: WebAssembly.Memory;
  readonly #shared: WebAssembly.Memory;

  constructor({ memory, shared }: Memories) {
    this.memory = memory;
    this.#shared = shared;
  }

  get architecture(): 'arm64' | 'x64' {
    return current?.machine === X86_64 ? 'x64' : 'arm64';
  }

  pid(): number {
    return current?.tid ?? 0;
  }

  container(): number {
    return current?.container ?? 0;
  }

  readShared(address: number, length: number): Uint8Array | null {
    const { buffer } = this.#shared;
    const start = address - SHARED_START;
    return start + length <= buffer.byteLength ? new Uint8Array(buffer, start, length).slice() : null;
  }
}

/** What ended the last program inside the kernel. Normally that is its call to end, which traps. */
let lastError: unknown;

/** Tells before the kernel hears of it, because it may have this worker stopped then. */
function reportBroken(error: unknown): void {
  if (setUp.options.watchBroken) post({ type: 'broken', text: who() + ((error as Error).stack ?? error) });
}

function traceInstall(regions: Uint32Array, bytes: number, ms: number): void {
  const addresses = [...regions].map((address) => address.toString(16)).join(' ');
  log(`translated ${regions.length} regions in ${bytes} bytes, ${(ms * 1000).toFixed(0)} µs: ${addresses}`);
}

/** While a program runs, it says at most once in so many milliseconds what it is looking for. */
const WANTED_INTERVAL = 1000;
let lastWanted = -Infinity;

/** Tells the translator outside of all programs what this one has looked for. See translations.ts. */
function sayWhatIsWanted(jit: Jit, isOver: boolean): void {
  const now = performance.now();
  if (!isOver && now - lastWanted < WANTED_INTERVAL) return;
  const wanted = jit.takeWanted(isOver);
  if (!wanted.length) return;
  lastWanted = isOver ? -Infinity : now;
  post({ type: 'wanted', container: current!.container, wanted, isOver });
}

/** Remembers what the kernel thread says about translations. */
function hear({ added, removed }: TranslationNews): void {
  for (const name of removed) translations.delete(name);
  for (const translation of added) {
    const others = translations.get(translation.name) ?? [];
    translations.set(translation.name, [...others, translation]);
  }
}

function memoriesOf({ space, memories }: SpaceMessage): Memories {
  if (memories) known.set(space, memories);
  return known.get(space)!;
}

/** The space for a message. Creates the instances if the last program was in another one. */
function enterSpace(message: SpaceMessage): Space {
  const memories = memoriesOf(message);
  if (space?.memories !== memories) space = new Space(message.space, memories);
  return space;
}

/** The signal for what the browser says when wasm code breaks. */
function signalFor(error: unknown): number {
  if (error instanceof WebAssembly.Exception) return SIGABRT;
  const { message } = error as Error;
  if (/unreachable/.test(message)) return SIGILL;
  if (/unaligned/.test(message)) return SIGBUS;
  if (/divide by zero|unrepresentable|integer overflow/.test(message)) return SIGFPE;
  return SIGSEGV; // Addresses out of bounds, bad function pointers, stack overflow.
}

/**
 * Runs a program in the emulator. Returns what the kernel says to do after that. `parent`
 * has the memory that the child of a `fork` begins with, and `rest` what is left of a process that has slept.
 */
function runEmulated(space: Space, start: Start, parent?: SpaceMessage, rest?: Rest): number {
  const { host } = space.kernel;
  const isComplete = !rest || space.wake(rest);
  const { kind, cpu } = start;
  // The memory of a child is still empty.
  const from = parent ? memoriesOf(parent) : space.memories;
  const emulator = ifRoom(() => (kind === 'program' ? space.emulatorFor(start) : space.emulatorOf(from)));
  if (!emulator) return endWithoutRoom(space, parent !== undefined);
  const { exports, jit } = emulator;
  jit.begin(start.machine);
  let run = kind === 'program' ? exports.start : () => exports[kind === 'fork' ? 'forked' : 'resume'](cpu);
  let error: unknown;
  let first: unknown;
  let signal = 0;
  host.run();
  const end = (signal: number) => {
    // As soon as the kernel hears of the end, somebody can remove the container. Then it is too late.
    sayWhatIsWanted(jit, true);
    return host.stopped(signal);
  };
  if (!isComplete) return end(SIGKILL);
  if (parent && !copyParent(space, start, parent, true)) return end(SIGSEGV);
  for (;;) {
    try {
      run();
      error = new Error('The emulator returned');
    } catch (thrown) {
      error = thrown;
    }
    // Nothing of the kernel is running any more, but a call that was refused has left its part of the stack behind.
    host.set_stack_pointer(start.stack);
    // A program ends by a call, which leaves everything behind with a trap.
    if (host.is_inside()) {
      lastError = error;
      return end(0);
    }
    reportBroken(error);
    // It breaks while it handles the first one, or it has broken while it held a lock. So it is our fault.
    if (signal) {
      space.isLost = true;
      post({ type: 'faulty', reason: (first as Error).message });
      return end(SIGKILL);
    }
    first = error;
    signal = signalFor(error);
    run = () => {
      const cpu = exports.trapped(signal === SIGFPE || signal === SIGABRT ? SIGILL : signal);
      if (!cpu) throw error;
      signal = 0;
      exports.resume(cpu);
    };
  }
}

/** Undefined if there is no room for the instances that a program needs. That must not end more than this one program. */
function ifRoom<T>(create: () => T): T | undefined {
  try {
    return create();
  } catch (error) {
    // This is also what the browser throws when it has no memory for an instance.
    if (!(error instanceof RangeError)) throw error;
    log(`There is no room for a program: ${error.message}`);
    return undefined;
  }
}

/** Ends a program that has not begun. As on Linux, `fork` fails, and a new program is killed: the one before it is gone. */
function endWithoutRoom({ kernel: { host } }: Space, isFork: boolean): number {
  host.run();
  if (isFork) host.fork_copied(0);
  else post({ type: 'no-room' });
  return host.stopped(SIGKILL);
}

/** Makes a memory at least this large, if there is room. */
function growPatiently(memory: WebAssembly.Memory, id: number, bytes: number): void {
  if (!enlarge(memory, id, pagesFor(bytes))) throw new RangeError('The browser has no room for a memory');
}

/** See `Room.enlarge`. If there is no room, people can see that too. */
function enlarge(memory: WebAssembly.Memory, id: number, needed: number, good?: number): boolean {
  if (room().enlarge(memory, id, needed, good)) return true;
  post({ type: 'no-memory', asked: (needed - memory.grow(0)) * PAGE });
  return false;
}

/** How much the memories of all programs may still grow. */
const room = (): Room => (knownRoom ??= new Room(setUp.threads, (missing, isRefused) => post({ type: 'needs-memory', missing, isRefused })));
let knownRoom: Room | undefined;

/** `parent` has the memory that the child of a `fork` begins with. */
function runWasm(space: Space, start: Start, parent?: SpaceMessage): number {
  const { host } = space.kernel;
  let signal = 0;
  try {
    let program = wasmPrograms.get(start.identity);
    if (!program) {
      program = compileProgram(readProgram(space.kernel, start.file));
      wasmPrograms.set(start.identity, program);
      if (wasmPrograms.size > PROGRAMS_TO_KEEP) wasmPrograms.delete(wasmPrograms.keys().next().value!);
    }
    growPatiently(space.memory, space.id, initialSize(program));
    const { exports } = new WebAssembly.Instance(program.module, {
      wosix_1: space.kernel.imports('wosix_1'),
      linux_1: space.kernel.imports('linux_1'), // Only for tests of the kernel.
      env: { memory: space.memory },
    });
    // The C library has such a function. The loader can add one to others.
    space.runHandler = (exports.wosix_signal ?? exports['cauldron.run_handler']) as never;
    // Nothing of the program has run until here, because nobody could have stopped it.
    host.run();
    signal = SIGSEGV;
    // Creating the instance has written the program's data, so the copy has to come after it.
    if (parent && !copyParent(space, start, parent, false)) return host.stopped(signal);
    const call = (name: string, ...args: number[]) => (exports[name] as (...args: number[]) => void)(...args);
    if (parent) {
      call('wosix_forked', start.cpu);
    } else {
      if (START_FUNCTION in exports) call(START_FUNCTION);
      call('_start');
    }
    (space.kernel.exports['wosix_1.exit'] as (status: number) => void)(0);
  } catch (error) {
    host.set_stack_pointer(start.stack); // As in runEmulated.
    if (!signal) {
      log(`Cannot start a program: ${(error as Error).message}`);
      host.run();
    } else if (host.is_inside()) {
      lastError = error;
    } else {
      signal = signalFor(error);
      reportBroken(error);
    }
  }
  return host.stopped(signal);
}

/**
 * Waits until all other threads of a program have left, for `execve`. Returns false
 * if one of them had to be stopped, because then the memory cannot be used again.
 */
function waitUntilAlone({ id }: Space): boolean {
  const { threads } = setUp;
  for (;;) {
    const count = Atomics.load(threads, id);
    if ((count & ~BROKEN) === 1) return !(count & BROKEN);
    Atomics.wait(threads, id, count, 100);
  }
}

/** Runs a thread to its end, and all programs that it turns into with `execve`. */
function runThread({ start, space: where, parent, rest }: Extract<ToWorker, { type: 'start' }>): void {
  const space = ifRoom(() => enterSpace(where));
  if (!space) return post({ type: 'not-begun' });
  const { kernel } = space;
  const { host } = kernel;
  const programs: string[] = [];
  const cpuTime = platform.cpuTime?.() ?? 0;
  let isBroken = false;
  let then: number;
  for (;;) {
    current = start;
    space.attach(start);
    const copied = start.kind === 'fork' ? parent : undefined;
    then = start.machine ? runEmulated(space, start, copied, rest) : runWasm(space, start, copied);
    if (then === LEAVE) return; // The kernel thread is about to stop this worker.
    if (then === REPORT) {
      return post({ type: 'panic', text: `The kernel broke during a call, ${who()}${(lastError as Error)?.stack ?? lastError}` });
    }
    if (start.machine) space.emulator.jit.end();
    programs.unshift(start.identity);
    if (then !== PROGRAM) break;
    // `execve`: the process goes on with another program, in an empty memory.
    isBroken = !waitUntilAlone(space);
    const next = kernel.with(START_SIZE, (address) => {
      kernel.check(host.take_start(address), 'take_start');
      return readStart(kernel, address);
    });
    // A program in wasm needs a memory of another kind than an emulated one, see `createProcessMemory`.
    const fits = (next.machine === 0) === (start.machine === 0);
    if (!isBroken && fits) isBroken = space.clean(start.machine !== 0).isBroken;
    if (isBroken || !fits) {
      host.hand_over();
      then = FREE;
      break;
    }
    start = next;
    rest = undefined;
  }
  isBroken ||= space.isLost;
  const isEmulated = start.machine !== 0;
  const counts = setUp.options.stats && isEmulated ? readCounts(space, cpuTime) : undefined;
  // One that only gives its worker back still uses the memory.
  if (then === HELD) {
    current = undefined;
    return post({ type: 'ended', then, programs, used: 0, isBroken, counts });
  }
  // The last thread of a program leaves a clean memory behind.
  const left = (Atomics.sub(setUp.threads, space.id, 1) & ~BROKEN) - 1;
  Atomics.notify(setUp.threads, space.id);
  const cleaned = left === 0 && then === FREE && !isBroken ? space.clean(isEmulated) : { used: 0, isBroken };
  current = undefined;
  post({ type: 'ended', then, programs, ...cleaned, counts });
}

/**
 * The memory of a child begins as a copy of its parent's. The parent waits for this. The list
 * of ranges comes from the program, so this can fail, or take so long that somebody stops this
 * worker. Returns whether the child can begin.
 */
function copyParent(space: Space, { ranges, count }: Start, parent: SpaceMessage, isEmulated: boolean): boolean {
  let isComplete = true;
  try {
    const from = memoriesOf(parent).memory;
    const list = readRanges(from, ranges, count);
    // The emulator says how much the child needs. A program in wasm has all of its memory itself.
    const size = isEmulated ? endOf(list) : from.buffer.byteLength;
    // A hostile program could ask for any size.
    if (size > from.buffer.byteLength) throw new RangeError('The parent has less memory');
    growPatiently(space.memory, space.id, size);
    copyRanges(space.memory, from, list);
    if (isEmulated) forgetWasted(space.memory);
    if (space.container && space.kernel.host.has_memory_limit(space.container)) {
      const use = isEmulated ? countEmulated(from, space.memories.shared) : countWasm(from);
      space.kernel.host.note_fork_memory(Math.min(use.own, 2 ** 32 - 1));
    }
  } catch (error) {
    log(`Cannot copy the memory for fork: ${(error as Error).message}`);
    isComplete = false;
  }
  return space.kernel.host.fork_copied(isComplete ? 1 : 0) !== 0 && isComplete;
}

function readCounts({ memory, emulator: { exports, jit } }: Space, start: number): ThreadCounts {
  let [interpreted, translated, lookups] = [0, 0, 0];
  try {
    const address = exports.counters() >>> 0;
    // It is 0 if the thread was told to end before it began.
    if (address) [interpreted, translated, lookups] = Array.from(new BigUint64Array(memory.buffer, address, 3), Number);
  } catch {
    // The program has changed what its emulator keeps there.
  }
  return { cpuTime: (platform.cpuTime?.() ?? 0) - start, interpreted, translated, lookups, jit: jit.takeCounts() };
}

/** Set while the code for a trace is loading. */
let loading: Promise<void> | undefined;

async function loadTracer(): Promise<void> {
  ({ Tracer: Trace } = await import('./strace.ts'));
  loading = undefined;
}

function answer(message: ToWorker): void {
  if ('translations' in message && message.translations) hear(message.translations);
  switch (message.type) {
    case 'set-up':
      setUp = message;
      common = commonImports(message.memory, message.started, { panic: (text) => post({ type: 'panic', text }), log });
      if (message.options.strace) loading = loadTracer();
      break;
    case 'prepare':
      // Whoever starts a program here later tries it again.
      ifRoom(() => enterSpace(message).prepare());
      break;
    case 'start':
      runThread(message);
      break;
    case 'copy':
      post({ type: 'copied', copied: ifRoom(() => enterSpace(message.space))?.copy() ?? null });
      break;
    case 'load':
      const loaded = ifRoom(() => enterSpace(message.space))?.load(message.image, message.isUsed);
      post({ type: 'loaded', ...(loaded ?? { used: 0, isBroken: true }) });
      break;
  }
}

platform.parent.listen((message: ToWorker) => {
  if (loading) loading = loading.then(() => answer(message));
  else answer(message);
});
