// --strace: shows the Linux calls of programs, the way the real `strace -f` does.
//
// `Tracer` runs in a program's worker, between the emulator and the kernel. It turns
// calls into text there, because what they point at is only there, and only before or
// right after the call. `TraceLog` gets the pieces from all threads, and joins them
// into lines. How each call looks is in strace-calls.ts and the files that it names.
//
// The output is that of strace 7.2, except for this:
//
// - An interrupted call shows EINTR. Linux has more codes, which only a debugger sees.
// - Signals that a program ignores are missing. The kernel does not even send them.
// - The first program of a container has no address for its environment, because nobody
//   in the container has started it.
// - The texts for errors are those of glibc. strace has them from its own C library.
// - An ioctl with several names shows those that a program in a container can mean:
//   TCGETS, and not also SNDCTL_TMR_TIMEBASE.
// - Netlink messages are decoded if this thread has opened the socket, or if the
//   address says that it is one. strace asks the kernel what a file descriptor is.
//   For the same reason, network interfaces have numbers and not names.
// - Rare things are addresses and numbers: quotas, bpf, perf, the registers for ptrace,
//   the filters of seccomp, devices that no container has, and the addresses of rare
//   kinds of sockets. The hundred settings that Linux tells with each network interface
//   (IFLA_AF_SPEC) are bytes.
// - The CPU clock of a process is MAKE_PROCESS_CPUCLOCK(19, CPUCLOCK_SCHED). Some builds
//   of strace only know its number.
// - Calls that take longer than 100 ms show their time.

import { calls } from './strace-calls.ts';
import { ERRORS } from './strace-errors.ts';
import {
  hex,
  low,
  Memory,
  quote,
  Shape,
  type AddressRange,
  type Argument,
  type Call,
  type MemorySource,
} from './strace-print.ts';
import { signalInfo, signalName, type SignalInfo } from './strace-structures.ts';

/** One call's import, as the emulator gets it. Numbers are the generic Linux ones (arm64 table). */
export type LinuxCall = (
  number: number,
  a0: bigint,
  a1: bigint,
  a2: bigint,
  a3: bigint,
  a4: bigint,
  a5: bigint,
) => bigint;

/** What the traced thread's side needs to know. All of it is read again for every call, since memories grow. */
export interface Tracee extends MemorySource {
  /** The process's memory. Guest address = wasm address. */
  readonly memory: WebAssembly.Memory;
  /** Reads guest memory at 0xC000_0000 and above, which is in another memory. */
  readShared?(address: number, length: number): Uint8Array | null;
  /** For the few things that differ: `struct stat`, `epoll_event`, some flags of `open`. */
  architecture: 'arm64' | 'x64';
  /** The thread's number, for the [pid N] prefix. */
  pid(): number;
  /** Process numbers are only unique in a container. The log shows this if there are several. */
  container?(): string | number;
}

export interface TracerOptions {
  /** How much of a string to show, as `strace -s`. 32 if missing. */
  strings?: number;
  /** All fields of structures, as `strace -v`. */
  verbose?: boolean;
  /** Which addresses `readShared` is for. Only tests change this, to use those of a real Linux. */
  shared?: AddressRange;
}

interface FromThread {
  pid: number;
  container?: string | number;
  /** In milliseconds since 1970. */
  time: number;
}

/**
 * A call has begun, if it has no `end`. It has ended, if it has no `begin`. With both, it
 * is over already. `time` is always when it began. That also says which parts belong together.
 */
interface CallEvent extends FromThread {
  type: 'call';
  name: string;
  /** `read(3` */
  begin?: string;
  /** Whether `begin` has all arguments. */
  isWhole?: boolean;
  /** `, "text", 4096)` */
  end?: string;
  result?: string;
  /** The name of the error. */
  error?: string;
  /** When it ended. */
  ended?: number;
}

/** Something that has a line of its own. An `exit` without a text only says that the thread is gone. */
interface TextEvent extends FromThread {
  type: 'program' | 'signal' | 'exit' | 'note';
  text: string;
}

/** What a worker sends to the log. Plain objects, posted through postMessage. */
export type TraceEvent =
  | CallEvent
  | TextEvent
  /** Where the log can look what a thread is doing at any time. See `Window`. */
  | (FromThread & { type: 'window'; window: SharedArrayBuffer; isArm: boolean });

const { timeOrigin } = performance;
/** Milliseconds since 1970, with a fraction. All threads agree on this. */
const now = (): number => timeOrigin + performance.now();

const CLOSE = 57;
const EXIT = 93;
const EXIT_GROUP = 94;
const GETTID = 178;
const SOCKET = 198;
const CLONE = 220;
const EXECVE = 221;
const EXECVEAT = 281;
const CLONE3 = 435;
const CLONE_VFORK = 0x4000n;
const AF_NETLINK = 16n;

const nameOfCall = (number: number): string => calls[number]?.name ?? hex(number);

/** For numbers that no Linux has. */
const unknownShape = (number: number): Shape =>
  new Shape(`syscall_${hex(number)}`, Array.from({ length: 6 }, (): Argument => (value) => hex(value)));

const rawArguments = (args: readonly bigint[]): string => args.map((value) => hex(value)).join(', ');

/** One call on its way: turns its arguments into text, before and after it. */
class Traced implements Call {
  readonly number: number;
  readonly args: readonly bigint[];
  readonly memory: Memory;
  readonly pid: number;
  readonly isArm: boolean;
  readonly strings: number;
  readonly verbose: boolean;
  readonly netlinkProtocol: Call['netlinkProtocol'];
  readonly time = now();
  readonly shape: Shape;
  result = 0n;
  error = 0;
  kept: unknown;
  /** The beginning, as long as the log has not got it. */
  unsent: string | undefined;
  /** The arguments that have not been printed yet start here. */
  #next = 0;
  #list: readonly Argument[] = [];
  /** What separates the next argument from the one before. */
  #separator = '';

  constructor(
    number: number,
    args: readonly bigint[],
    from: Pick<Call, 'memory' | 'pid' | 'isArm' | 'strings' | 'verbose' | 'netlinkProtocol'>,
  ) {
    this.number = number;
    this.args = args;
    this.memory = from.memory;
    this.pid = from.pid;
    this.isArm = from.isArm;
    this.strings = from.strings;
    this.verbose = from.verbose;
    this.netlinkProtocol = from.netlinkProtocol;
    this.shape = calls[number] ?? unknownShape(number);
  }

  get isWhole(): boolean {
    return this.#next === this.#list.length;
  }

  /** Whether one wants to see the call before it has ended. */
  get waits(): boolean {
    try {
      return this.shape.waits?.(this) ?? false;
    } catch {
      return true;
    }
  }

  /** `read(3`: everything up to the first argument that the call fills in. */
  begin(): string {
    const { name, args } = this.shape;
    try {
      this.kept = this.shape.keeps?.(this);
      this.#list = typeof args === 'function' ? args(this) : args;
      let text = '';
      for (; this.#next < this.#list.length; this.#next++) {
        const show = this.#list[this.#next];
        const value = this.args[this.#next];
        if (typeof show === 'function') {
          text += this.#add(show(value, this));
          continue;
        }
        const first = show.first?.(value, this) ?? null;
        text += this.#add(first);
        if (first !== null) this.#separator = '';
        break;
      }
      return `${name}(${text}`;
    } catch {
      // A mistake in this file must not break a program.
      this.#list = [];
      this.#next = 0;
      return `${name}(${rawArguments(this.args)}`;
    }
  }

  /** The other arguments. */
  end(result: bigint): string {
    this.result = result;
    this.error = result < 0n && result >= -4095n ? Number(-result) : 0;
    try {
      let text = '';
      for (; this.#next < this.#list.length; this.#next++) {
        const show = this.#list[this.#next];
        text += this.#add((typeof show === 'function' ? show : show.late)(this.args[this.#next], this));
      }
      return `${text})`;
    } catch {
      this.#next = this.#list.length;
      return `${this.#separator}...)`;
    }
  }

  #add(text: string | null): string {
    if (text === null) return '';
    const separator = this.#separator;
    this.#separator = ', ';
    return separator + text;
  }

  /** What is behind the `=`. */
  describeResult(): Pick<CallEvent, 'result' | 'error'> {
    if (this.error) {
      const known = ERRORS[this.error];
      if (!known) return { result: `-1 (errno ${this.error})`, error: String(this.error) };
      return { result: `-1 ${known[0]} (${known[1]})`, error: known[0] };
    }
    try {
      return { result: this.shape.result?.(this) ?? String(this.result) };
    } catch {
      return { result: String(this.result) };
    }
  }
}

/**
 * What a thread is doing right now, in shared memory: its call, the arguments, and
 * since when. So the log can show a call that hangs although nobody expected it to
 * wait, without a message before each call.
 */
class Window {
  readonly buffer: SharedArrayBuffer;
  readonly #numbers: BigUint64Array<SharedArrayBuffer>;
  readonly #times: Float64Array<SharedArrayBuffer>;

  constructor(buffer = new SharedArrayBuffer(10 * 8)) {
    this.buffer = buffer;
    this.#numbers = new BigUint64Array(buffer);
    this.#times = new Float64Array(buffer);
  }

  set(call: Call & { time: number }): void {
    const numbers = this.#numbers;
    numbers[1] = BigInt(call.number);
    numbers[2] = BigInt(call.pid);
    this.#times[3] = call.time;
    for (let index = 0; index < 6; index++) numbers[4 + index] = call.args[index];
    Atomics.store(numbers, 0, 1n);
  }

  clear(): void {
    Atomics.store(this.#numbers, 0, 0n);
  }

  get(): { number: number; pid: number; time: number; args: bigint[] } | null {
    const numbers = this.#numbers;
    if (Atomics.load(numbers, 0) === 0n) return null;
    return {
      number: Number(numbers[1]),
      pid: Number(numbers[2]),
      time: this.#times[3],
      args: Array.from(numbers.subarray(4)),
    };
  }
}

const wide = (value: bigint): bigint => BigInt.asUintN(64, value);

/** The arguments as the kernel sees them. They arrive as signed numbers. */
const unsigned = (args: readonly bigint[]): bigint[] =>
  Array.from({ length: 6 }, (_, index) => wide(args[index] ?? 0n));

/** What the kernel offers emulators. Some of it says more than the calls do. See docs/machine.md. */
interface LinuxImports {
  call: LinuxCall;
  exec_info(to: number, length: number): number;
  take_signal(to: number): number;
  fault(signal: number, code: number, address: bigint): void;
  exit_thread(status: number, release: number): void;
}

/** The parent of a `vfork`, while its thread is the child. */
interface Parent {
  call: Traced;
  child: number;
}

/**
 * Runs in the program's worker. `watch` is all that an emulator needs. The rest is for
 * what does not go through its imports: `report` for calls that the emulator handles
 * itself (mmap, brk, clone, ...), and `exited` if somebody knows how a thread ended.
 */
export class Tracer {
  readonly #tracee: Tracee;
  readonly #send: (event: TraceEvent) => void;
  readonly #memory: Memory;
  readonly #options: TracerOptions;
  readonly #window = new Window();
  /** File descriptors that are netlink sockets, with their protocols. */
  readonly #netlink = new Map<number, number>();
  readonly #netlinkProtocol = (fd: number): number | undefined => this.#netlink.get(fd);
  #isWindowKnown = false;
  /** The kernel's function, for what this class wants to know itself. */
  #call: LinuxCall | undefined;
  /** The last call that went on to the kernel. */
  #passed: Traced | undefined;
  /** The innermost one is the last. */
  readonly #parents: Parent[] = [];
  /** What the program did wrong. Its signal has not arrived yet. */
  #fault: { signal: number; code: number; address: bigint } | undefined;

  constructor(tracee: Tracee, send: (event: TraceEvent) => void, options: TracerOptions = {}) {
    this.#tracee = tracee;
    this.#send = send;
    this.#options = options;
    this.#memory = new Memory(tracee, options.shared);
  }

  /**
   * Shows everything that an emulator does with its imports from `linux_1`: calls,
   * signals, exits, and new programs. Changes `imports`, so do this before they are used.
   */
  watch(imports: object): void {
    const linux = imports as Partial<LinuxImports>;
    const { call, exec_info, take_signal, fault, exit_thread } = linux;
    for (const [name, run] of Object.entries(imports)) {
      if (typeof run === 'function') Object.assign(linux, { [name]: this.#guard(run) });
    }
    if (call) linux.call = this.wrap(call);
    if (exec_info) {
      linux.exec_info = (to, length) => {
        const size = exec_info(to, length);
        if (size > 0 && size <= length) this.#showProgram(to >>> 0, size);
        return size;
      };
    }
    if (take_signal) {
      const take = this.#guard(take_signal);
      linux.take_signal = (to) => {
        const news = take(to);
        const IS_FOUND = 1;
        if (news & IS_FOUND) this.delivery(to);
        return news;
      };
    }
    if (fault) {
      const queue = this.#guard(fault);
      linux.fault = (signal, code, address) => {
        this.#fault = { signal, code, address: wide(address) };
        queue(signal, code, address);
      };
    }
    if (exit_thread) {
      linux.exit_thread = (status, release) => {
        this.#leave(this.#start(EXIT, unsigned([BigInt(status)])));
        exit_thread(status, release);
      };
    }
  }

  /** Only shows the calls. */
  wrap(call: LinuxCall): LinuxCall {
    this.#call = call;
    return (number, a0, a1, a2, a3, a4, a5) => {
      const traced = this.#start(number, [wide(a0), wide(a1), wide(a2), wide(a3), wide(a4), wide(a5)]);
      let result: bigint;
      try {
        result = call(number, a0, a1, a2, a3, a4, a5);
      } catch (error) {
        this.#broken(traced, error);
        throw error;
      }
      this.#finish(traced, result);
      this.#passed = traced;
      return result;
    };
  }

  /** For calls that somebody else carried out: number, arguments, result. */
  report(number: number, args: readonly bigint[], result: bigint): void {
    const values = unsigned(args);
    const passed = this.#passed;
    this.#passed = undefined;
    // The emulator passes some of its calls on to the kernel, so they were here before.
    if (passed?.number === number && values.every((value, index) => value === passed.args[index])) return;
    if (result === 0n && this.#isVfork(number, values)) this.#startVfork(number, values);
    else this.#finish(this.#start(number, values, true), result);
  }

  /** The same for a call that can take long. Call the function that this returns with the result. */
  begin(number: number, args: readonly bigint[]): (result: bigint) => void {
    const traced = this.#start(number, unsigned(args));
    return (result) => this.#finish(traced, result);
  }

  /** `status` is for SIGCHLD: the exit code or signal of the child. */
  signal(signal: number, code: number, pid: number, address: bigint, status = 0, uid = 0, value = 0n): void {
    this.#showSignal({ signal, code, pid, address, status, uid, value });
  }

  /** The same from the `Delivery` that `take_signal` has filled in. */
  delivery(address: number): void {
    this.#memory.refresh();
    const at = this.#memory.read(BigInt(address >>> 0), 80);
    // Another process wants something from the emulator. The program does not notice that.
    const REQUEST = -1;
    if (at?.i32(0) === REQUEST) return;
    this.#fault = undefined;
    if (!at) return;
    this.#showSignal({
      signal: at.i32(0),
      code: at.i32(4),
      pid: at.i32(8),
      uid: at.u32(12),
      status: at.i32(16),
      value: at.u64(24),
      address: at.u64(32),
    });
  }

  /** `status` is what `wait` returns for this thread. */
  exited(status: number): void {
    const signal = status & 0x7f;
    this.#sendText(
      'exit',
      signal
        ? `+++ killed by ${signalName(signal) ?? signal}${status & 0x80 ? ' (core dumped)' : ''} +++`
        : `+++ exited with ${(status >> 8) & 0xff} +++`,
    );
  }

  /** Free text, shown on a line of its own. */
  note(text: string): void {
    this.#sendText('note', text);
  }

  get #pid(): number {
    return this.#parents.at(-1)?.child ?? this.#tracee.pid();
  }

  #sendText(type: TextEvent['type'], text: string, pid = this.#pid): void {
    this.#send({ type, pid, container: this.#tracee.container?.(), time: now(), text });
  }

  #sendCall({ shape, pid, time }: Traced, rest: Partial<CallEvent>): void {
    this.#send({ type: 'call', pid, container: this.#tracee.container?.(), time, name: shape.name, ...rest });
  }

  #sendBegin(traced: Traced): void {
    if (traced.unsent === undefined) return;
    this.#sendCall(traced, { begin: traced.unsent, isWhole: traced.isWhole });
    traced.unsent = undefined;
  }

  // --- Calls ---------------------------------------------------------------------------

  /** If the call `isOver`, nobody has to know that it has begun. */
  #start(number: number, args: readonly bigint[], isOver = false): Traced {
    this.#memory.refresh();
    const traced = new Traced(number, args, {
      memory: this.#memory,
      pid: this.#pid,
      isArm: this.#tracee.architecture === 'arm64',
      strings: this.#options.strings ?? 32,
      verbose: this.#options.verbose ?? false,
      netlinkProtocol: this.#netlinkProtocol,
    });
    if (!this.#isWindowKnown) this.#showWindow(traced);
    traced.unsent = traced.begin();
    if (isOver) return traced;
    if (traced.waits) this.#sendBegin(traced);
    this.#window.set(traced);
    return traced;
  }

  #showWindow({ pid, isArm, time }: Traced): void {
    this.#isWindowKnown = true;
    const container = this.#tracee.container?.();
    this.#send({ type: 'window', pid, container, time, window: this.#window.buffer, isArm });
  }

  #finish(traced: Traced, result: bigint): void {
    const { number, args } = traced;
    this.#window.clear();
    // In the child of a `vfork`, these return the child's number to the parent.
    const parent = result > 0n && endsVfork(number) ? this.#parents.pop() : undefined;
    if (parent && isExit(number)) {
      this.#leave(traced);
    } else {
      this.#memory.refresh();
      const end = traced.end(parent ? 0n : result);
      this.#sendCall(traced, { begin: traced.unsent, end, ...traced.describeResult(), ended: now() });
    }
    if (parent) this.#finish(parent.call, result);
    if (number === CLOSE) this.#netlink.delete(low(args[0]));
    if (number === SOCKET && result >= 0n) {
      this.#netlink.delete(Number(result));
      if (args[0] === AF_NETLINK) this.#netlink.set(Number(result), low(args[2]));
    }
  }

  /** The kernel did not come back from a call. */
  #broken(traced: Traced, error: unknown): void {
    const message = error instanceof Error ? error.message : String(error);
    this.#window.clear();
    this.#sendBegin(traced);
    // `execve` is over when the new program begins.
    if (traced.number === EXECVE || traced.number === EXECVEAT) return;
    if (isExit(traced.number)) return this.#leave(traced);
    // This is how threads end. Everything else is a mistake in the kernel.
    if (!/unreachable/i.test(message)) this.#sendCall(traced, { end: ')', result: `? (${message})`, ended: now() });
    this.#gone();
  }

  /** `exit(0) = ?` and `+++ exited with 0 +++`. */
  #leave({ pid, args }: Traced): void {
    this.#window.clear();
    this.#sendText('exit', `+++ exited with ${low(args[0]) & 0xff} +++`, pid);
  }

  // --- Programs, signals and the end ----------------------------------------------------------

  /** Shows a trap, which means that the thread has ended. */
  #guard<A extends unknown[], R>(run: (...args: A) => R): (...args: A) => R {
    return (...args) => {
      try {
        return run(...args);
      } catch (error) {
        this.#gone();
        throw error;
      }
    };
  }

  /** The kernel has ended this thread. Why is only known if it was the thread's own mistake. */
  #gone(): void {
    const fault = this.#fault;
    this.#fault = undefined;
    if (fault) this.#showSignal(fault);
    this.#sendText('exit', fault ? `+++ killed by ${signalName(fault.signal) ?? fault.signal} +++` : '');
  }

  /** The kernel has two numbers here, then the arguments, the environment and the program's path. */
  #showProgram(address: number, size: number): void {
    this.#memory.refresh();
    const at = this.#memory.read(BigInt(address), size);
    if (!at || size < 8) return;
    const [argumentCount, variableCount] = [at.u32(0), at.u32(4)];
    const texts: Uint8Array[] = [];
    const bytes = at.bytes(8, size - 8);
    for (let start = 0; start < bytes.length; ) {
      const end = bytes.indexOf(0, start);
      if (end < 0) break;
      texts.push(bytes.subarray(start, end));
      start = end + 1;
    }
    const limit = this.#options.strings ?? 32;
    const shown = texts.slice(0, Math.min(argumentCount, limit)).map((text) => quoteStart(text, limit));
    if (argumentCount > limit) shown.push('...');
    const path = texts.at(-1);
    if (!path) return;
    const variables = `/* ${variableCount} var${variableCount === 1 ? '' : 's'} */`;
    this.#sendText('program', `execve(${quote(path)}, [${shown.join(', ')}], [${variables}])`);
  }

  #showSignal(known: Partial<SignalInfo> & { signal: number }): void {
    const info = { code: 0, error: 0, pid: 0, uid: 0, status: 0, userTime: 0n, systemTime: 0n };
    const rest = { value: 0n, address: 0n, call: 0, architecture: 0 };
    const name = signalName(known.signal) ?? known.signal;
    this.#sendText('signal', `--- ${name} ${signalInfo({ ...info, ...rest, ...known }, nameOfCall)} ---`);
  }

  // --- vfork ---------------------------------------------------------------------------
  //
  // The same thread first is the parent, then the child until its `execve` or `exit`, and
  // then the parent again. Only the child's side reports the call, with 0 as its result.

  #isVfork(number: number, args: readonly bigint[]): boolean {
    if (number === CLONE) return (args[0] & CLONE_VFORK) !== 0n;
    if (number !== CLONE3) return false;
    this.#memory.refresh();
    return ((this.#memory.read(args[0], 8)?.u64(0) ?? 0n) & CLONE_VFORK) !== 0n;
  }

  #startVfork(number: number, args: readonly bigint[]): void {
    const call = this.#start(number, args);
    this.#window.clear();
    // From here on, the kernel sees the child. Only the kernel knows its number.
    const child = this.#call?.(GETTID, 0n, 0n, 0n, 0n, 0n, 0n) ?? 0n;
    this.#parents.push({ call, child: child > 0n ? Number(child) : call.pid });
  }
}

const isExit = (number: number): boolean => number === EXIT || number === EXIT_GROUP;
const endsVfork = (number: number): boolean => isExit(number) || number === EXECVE || number === EXECVEAT;

/** A text that is cut like all others. */
const quoteStart = (text: Uint8Array, limit: number): string =>
  text.length > limit ? `${quote(text, limit)}...` : quote(text);

// --- The log ---------------------------------------------------------------------------

export interface TraceLogOptions {
  /** Red for calls that are missing in the kernel, yellow for other errors. */
  color?: boolean;
  /** How long every call took, as `strace -T`. */
  times?: boolean;
  /** When every line happened, as `strace -tt`. */
  clock?: boolean;
}

/** How long nothing happens until the log shows what threads are waiting for, in milliseconds. */
const QUIET = 200;
/** How often it looks for calls that hang while other threads go on. */
const LOOK_AGAIN = 500;
/** Calls that take longer show their time in any case. */
const LONG = 100;
/** Where results begin. */
const COLUMN = 40;

const RED = '\x1b[1;31m';
const YELLOW = '\x1b[33m';
const CYAN = '\x1b[36m';
const PLAIN = '\x1b[0m';

/** A thread, as far as the log knows. */
interface Known {
  key: string;
  /** The call that has begun, if any. */
  open: CallEvent | undefined;
  /** Whether a line for that call has been written, with `<unfinished ...>` at its end. */
  isShown: boolean;
  /** Whether that is a call from the thread's window. Then its real beginning still comes. */
  isGuess: boolean;
  /** When the thread has ended. */
  ended: number;
  /** Whether the log has said how. */
  isEndShown: boolean;
}

/** The log forgets threads that have ended when it knows this many, */
const MOST_KNOWN = 2000;
/** but not in the first few seconds, because the last events of a thread can come late. */
const LATE = 10_000;

/**
 * Runs where the output is written. Joins the events of all threads into lines, the way
 * strace -f does: a call that is still running when another thread's line comes is shown
 * as `read(3 <unfinished ...>` and later `<... read resumed>...`.
 */
export class TraceLog {
  readonly #write: (text: string) => void;
  readonly #options: TraceLogOptions;
  readonly #threads = new Map<string, Known>();
  readonly #windows = new Map<Window, Extract<TraceEvent, { type: 'window' }>>();
  readonly #containers = new Set<string | number | undefined>();
  /** The thread whose call is the last thing that has happened. Its line is not written yet. */
  #current: Known | undefined;
  /** The thread of the last line. */
  #latest: Known | undefined;
  #alive = 0;
  #hasBegun = false;
  /** Whether nothing has happened since the last `flush`. */
  #isFlushed = false;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #lastEvent = 0;
  #lastLook = 0;

  constructor(write: (text: string) => void, options: TraceLogOptions = {}) {
    this.#write = write;
    this.#options = options;
  }

  add(event: TraceEvent): void {
    this.#isFlushed = false;
    switch (event.type) {
      case 'window':
        this.#windows.set(new Window(event.window), event);
        return;
      case 'program':
        this.#beginProgram(event);
        break;
      case 'exit':
        this.#exit(this.#threadOf(event), event);
        break;
      case 'call':
        if (event.begin === undefined) this.#endCall(this.#threadOf(event), event);
        else this.#beginCall(this.#threadOf(event), event);
        break;
      default:
        this.#line(this.#threadOf(event), event.time, event.text, CYAN);
    }
    this.#watch();
  }

  /**
   * Shows all calls that have not ended yet, for a program that hangs. The log also does
   * this by itself when nothing has happened for a moment, but then it shows each only once.
   */
  flush(): void {
    if (this.#isFlushed) return;
    this.#isFlushed = true;
    clearTimeout(this.#timer);
    this.#timer = undefined;
    const latest = this.#current ?? this.#latest;
    this.#interrupt();
    this.#look(0);
    for (const [key, { open, isShown }] of this.#threads) {
      if (!open || !isShown || key === latest?.key) continue;
      this.#write(`strace: Process ${this.#nameOf(key)} is still in ${open.begin} <unfinished ...>\n`);
    }
  }

  #threadOf({ type, container, pid, time }: FromThread & Pick<TraceEvent, 'type'>): Known {
    const key = `${container ?? ''}:${pid}`;
    const known = this.#threads.get(key);
    // A number can be used again, but not by late events of the thread that had it before.
    // How a thread has ended is the last of them.
    const isMissing = type === 'exit' && !known?.isEndShown;
    if (known && (!known.ended || time <= known.ended || isMissing)) return known;
    this.#interrupt();
    this.#containers.add(container);
    const thread = { key, open: undefined, isShown: false, isGuess: false, ended: 0, isEndShown: false };
    this.#threads.set(key, thread);
    this.#alive++;
    if (this.#hasBegun) this.#write(`strace: Process ${this.#nameOf(key)} attached\n`);
    this.#hasBegun = true;
    if (this.#threads.size > MOST_KNOWN + 2 * this.#alive) this.#forgetEnded();
    return thread;
  }

  #forgetEnded(): void {
    const limit = now() - LATE;
    for (const [key, { ended }] of this.#threads) {
      if (ended && ended < limit) this.#threads.delete(key);
    }
  }

  /** Numbers are only unique in a container. */
  #nameOf(key: string): string {
    return this.#containers.size > 1 ? key : key.slice(key.lastIndexOf(':') + 1);
  }

  /** The start of a program that nobody in the container has started. Others are known from `execve`. */
  #beginProgram(event: TextEvent): void {
    const known = this.#threads.get(`${event.container ?? ''}:${event.pid}`);
    if (known && !known.ended) return this.#forget(known);
    const thread = this.#threadOf(event);
    this.#line(thread, event.time, this.#join(thread, event.text, { time: event.time, result: '0' }), '');
  }

  // --- Calls ---------------------------------------------------------------------------

  #beginCall(thread: Known, event: CallEvent): void {
    this.#forget(thread);
    if (event.end !== undefined) {
      this.#line(thread, event.time, this.#join(thread, event.begin!, event), this.#colorOf(event));
      return;
    }
    this.#interrupt();
    thread.open = event;
    thread.isShown = false;
    this.#current = thread;
  }

  #endCall(thread: Known, event: CallEvent): void {
    const { open } = thread;
    // The end can come late, after the thread went on as another program in another worker.
    if (!open || open.time !== event.time) return;
    thread.open = undefined;
    if (this.#current === thread) {
      this.#current = undefined;
      this.#put(thread, open.time, this.#join(thread, open.begin!, event), this.#colorOf(event));
      return;
    }
    const start = `<... ${open.name} resumed>`;
    this.#line(thread, event.ended ?? event.time, this.#join(thread, start, event), this.#colorOf(event));
  }

  /** A thread that does something else has finished its call, even if nobody said so. */
  #forget(thread: Known): void {
    const { open } = thread;
    if (!open) return;
    if (thread.isGuess) {
      thread.isGuess = false;
      thread.open = undefined;
      return;
    }
    // After a successful `execve`, the first sign of life comes from the new program.
    const isNewProgram = open.name === 'execve' || open.name === 'execveat';
    this.#endCall(thread, { ...open, end: ')', result: isNewProgram ? '0' : '?' });
  }

  #exit(thread: Known, event: TextEvent): void {
    const { open } = thread;
    if (open && !thread.isGuess) {
      this.#endCall(thread, { ...open, end: open.isWhole ? ')' : ' <unfinished ...>)', result: '?' });
    }
    thread.open = undefined;
    if (event.text && !thread.isEndShown) {
      this.#line(thread, event.time, event.text, CYAN);
      thread.isEndShown = true;
    }
    if (thread.ended) return;
    thread.ended = event.time;
    this.#alive--;
  }

  /** Puts the parts of a call together, with the result in its column. */
  #join(thread: Known, start: string, event: Pick<CallEvent, 'time' | 'end' | 'result' | 'ended'>): string {
    const { end = '', result, time, ended = time } = event;
    const call = `${start}${end} `;
    const width = this.#prefix(thread).length;
    const { times } = this.#options;
    const duration = Math.max(ended - time, 0);
    const shown = times || duration > LONG ? ` <${(duration / 1000).toFixed(times ? 6 : 3)}>` : '';
    return `${call.padEnd(COLUMN - width)}= ${result}${shown}`;
  }

  #colorOf({ error }: CallEvent): string {
    if (!error) return '';
    return error === 'ENOSYS' ? RED : YELLOW;
  }

  // --- Lines ---------------------------------------------------------------------------

  /** Writes a line. The call that was about to be written gets one of its own first. */
  #line(thread: Known, time: number, text: string, color: string): void {
    this.#interrupt();
    this.#put(thread, time, text, color);
  }

  #interrupt(): void {
    const thread = this.#current;
    if (!thread) return;
    this.#current = undefined;
    thread.isShown = true;
    this.#put(thread, thread.open!.time, `${thread.open!.begin} <unfinished ...>`, '');
  }

  #put(thread: Known, time: number, text: string, color: string): void {
    this.#latest = thread;
    const line = this.#prefix(thread) + text;
    const clock = this.#options.clock ? `${showClock(time)} ` : '';
    this.#write(this.#options.color && color ? `${clock}${color}${line}${PLAIN}\n` : `${clock}${line}\n`);
  }

  /** Whose line it is, if there are others. */
  #prefix({ key, ended }: Known): string {
    const others = ended ? this.#alive : this.#alive - 1;
    return others > 0 ? `[pid ${this.#nameOf(key).padStart(5)}] ` : '';
  }

  // --- Calls that hang -------------------------------------------------------------------

  #watch(): void {
    this.#lastEvent = performance.now();
    if (this.#lastEvent - this.#lastLook > LOOK_AGAIN) this.#look(LOOK_AGAIN);
    if (this.#timer === undefined) this.#wait(QUIET);
  }

  #wait(time: number): void {
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      const left = this.#lastEvent + QUIET - performance.now();
      if (left > 1) return this.#wait(left);
      this.#interrupt();
      this.#look(QUIET / 2);
    }, time);
    // Only waiting for this must not keep Node running.
    (this.#timer as { unref?(): void }).unref?.();
  }

  /** Shows calls that have been running for this long, if their threads did not announce them. */
  #look(age: number): void {
    this.#lastLook = performance.now();
    for (const [window, event] of this.#windows) {
      const call = window.get();
      if (!call || now() - call.time < age) continue;
      const thread = this.#threadOf({ ...event, pid: call.pid, time: call.time });
      if (thread.open || thread.ended) continue;
      const begin = describeRemotely(call, event.isArm);
      thread.open = { type: 'call', name: nameOfCall(call.number), begin, pid: call.pid, time: call.time };
      thread.isGuess = true;
      thread.isShown = true;
      this.#line(thread, call.time, `${begin} <unfinished ...>`, '');
    }
  }
}

/** What can be said about a call without the memory of its process. */
function describeRemotely(call: { number: number; args: bigint[]; pid: number }, isArm: boolean): string {
  const memory = new Memory({ memory: { buffer: new ArrayBuffer(0) } });
  memory.refresh();
  const from = { memory, pid: call.pid, isArm, strings: 32, verbose: false, netlinkProtocol: () => undefined };
  return new Traced(call.number, call.args, from).begin();
}

/** `13:21:07.123456` */
function showClock(time: number): string {
  const date = new Date(time);
  const parts = [date.getHours(), date.getMinutes(), date.getSeconds()].map((part) => String(part).padStart(2, '0'));
  return `${parts.join(':')}.${String(Math.floor((time % 1000) * 1000)).padStart(6, '0')}`;
}
