// Programs that only consist of calls, to see what --strace makes of them.

import { TraceLog, Tracer, type LinuxCall, type TraceEvent, type TraceLogOptions } from '../../src/strace.ts';
import type { TracerOptions } from '../../src/strace.ts';

/** The numbers of the calls that the tests make. */
export const CALLS = {
  read: 63, write: 64, close: 57, openat: 56, fstat: 80, exit: 93, exit_group: 94, futex: 98, nanosleep: 101,
  kill: 129, getpid: 172, gettid: 178, socket: 198, sendto: 206, brk: 214, clone: 220, execve: 221, mmap: 222,
  wait4: 260, clone3: 435, epoll_ctl: 21, uname: 160,
};

/** What the kernel offers besides calls, as in docs/machine.md. */
export interface Extras {
  exec_info?(to: number, length: number): number;
  take_signal?(to: number): number;
  fault?(signal: number, code: number, address: bigint): void;
  exit_thread?(status: number, release: number): void;
}

/** The kernel ends a thread by a trap in the middle of a call. */
export const trap = (): never => {
  throw new WebAssembly.RuntimeError('unreachable');
};

/** The log, line by line. */
export class Log {
  readonly lines: string[] = [];
  readonly log: TraceLog;
  readonly #hasTimes: boolean;

  /** Without `hasTimes`, no call takes long. Otherwise, a slow computer would change the lines. */
  constructor({ hasTimes = false, ...options }: TraceLogOptions & { hasTimes?: boolean } = {}) {
    this.#hasTimes = hasTimes;
    this.log = new TraceLog((text) => {
      if (!text.endsWith('\n')) throw new Error(`Not a whole line: ${text}`);
      this.lines.push(...text.slice(0, -1).split('\n'));
    }, options);
  }

  /** Events go through a copy, as between workers. */
  readonly receive = (event: TraceEvent): void => {
    const copy = structuredClone(event);
    if (copy.type === 'call' && !this.#hasTimes) copy.ended = copy.time;
    this.log.add(copy);
  };

  /** The lines since the last time. */
  take(): string[] {
    return this.lines.splice(0);
  }
}

export interface ThreadOptions extends TracerOptions {
  container?: string | number;
  architecture?: 'arm64' | 'x64';
  extras?: Extras;
}

/** One thread of a program. The test says what the kernel answers. */
export class Thread {
  readonly memory = new WebAssembly.Memory({ initial: 4, maximum: 8, shared: true });
  readonly tracer: Tracer;
  /** What the emulator gets from the kernel, after the tracer has changed it. */
  readonly linux: { call: LinuxCall } & Extras;
  pid: number;
  /** What the kernel does with the next calls. */
  kernel: LinuxCall = () => 0n;
  #end = 0x1_0000;

  constructor(pid: number, send: (event: TraceEvent) => void, options: ThreadOptions = {}) {
    const { container, architecture = 'arm64', extras, ...rest } = options;
    this.pid = pid;
    const tracee = { memory: this.memory, architecture, pid: () => this.pid, container: () => container! };
    this.tracer = new Tracer(tracee, send, rest);
    this.linux = { call: (...args) => this.kernel(...args), ...extras };
    this.tracer.watch(this.linux);
  }

  get view(): DataView {
    return new DataView(this.memory.buffer);
  }

  /** Puts bytes, or a text with a zero at its end, into the memory. Returns the address. */
  put(data: string | Uint8Array | ArrayBuffer): number {
    const bytes = typeof data === 'string' ? new TextEncoder().encode(`${data}\0`) : new Uint8Array(data);
    const at = this.#end;
    new Uint8Array(this.memory.buffer).set(bytes, at);
    this.#end = (at + bytes.length + 15) & ~15;
    return at;
  }

  /** Makes a call. Texts become addresses. */
  call(name: keyof typeof CALLS, args: (number | bigint | string)[], result: number | LinuxCall = 0): bigint {
    this.kernel = typeof result === 'number' ? () => BigInt(result) : result;
    const [a0 = 0n, a1 = 0n, a2 = 0n, a3 = 0n, a4 = 0n, a5 = 0n] = args.map((value) =>
      BigInt(typeof value === 'string' ? this.put(value) : value),
    );
    return this.linux.call(CALLS[name], a0, a1, a2, a3, a4, a5);
  }

  /** For calls that the emulator has carried out itself. */
  report(name: keyof typeof CALLS, args: (number | bigint)[], result: number): void {
    this.tracer.report(CALLS[name], args.map(BigInt), BigInt(result));
  }
}
