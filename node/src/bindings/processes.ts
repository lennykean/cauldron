// `internalBinding` of `process_wrap`, `spawn_sync` and `signal_wrap`.

import { endingOf, launch, makePair, signalName, type Ending, type Launch } from '../children.ts';
import { call, view } from '../door.ts';
import { codedError } from '../failures.ts';
import * as files from '../files.ts';
import { HandleWrap } from '../handle.ts';
import { setNonblocking, StreamWrap } from '../handles.ts';
import { EPOLLERR, EPOLLHUP, EPOLLIN, EPOLLOUT, forgetSignal, inThisRound, listenToSignal, signalFd, takeSignals } from '../loop.ts';
import { now } from '../natives.ts';
import { callBack } from '../requests.ts';
import { BUFFER_SIZE, EVENTS, SMALL, SYS } from '../system.ts';
import { bytesOf } from '../text.ts';
import { variablePairs } from '../variables.ts';
import { asBuffer } from './buffer.ts';
import type { Pipe } from './streams.ts';

const SIGCHLD = 17;
const SIGKILL = 9;
const EINTR = -4;
const EINVAL = -22;
const ESRCH = -3;
const ENOTSUP = -95;

// --- Children that run at the same time ---------------------------------------------------------------------

/** What to do when a child ends, by its number. */
const children = new Map<number, (ending: Ending) => void>();

function lookForEndings(): void {
  for (const [pid, tell] of children) {
    const ending = endingOf(pid);
    if (!ending) continue;
    children.delete(pid);
    inThisRound(() => tell(ending));
  }
  if (!children.size) forgetSignal(SIGCHLD, lookForEndings);
}

interface Stdio {
  type: 'ignore' | 'pipe' | 'overlapped' | 'wrap' | 'inherit' | 'fd';
  handle?: StreamWrap;
  fd?: number;
}

const Flags = { Detached: 1 } as const;
const isSet = (id: unknown): boolean => id !== undefined && id !== null;

class Process extends HandleWrap {
  declare pid?: number;
  #pid = 0;

  constructor() {
    super('PROCESSWRAP');
  }

  spawn(
    file: string, args: unknown, cwd: unknown, env: unknown, stdio: Stdio[], flags: number, uid: unknown, gid: unknown,
  ): number {
    // The kernel cannot start a program for somebody else yet.
    if (isSet(uid) || isSet(gid)) return ENOTSUP;
    const pairs: [handle: Pipe, own: number][] = [];
    const theirs: number[] = [];
    let failure = 0;
    const sources = stdio.map(({ type, handle, fd }) => {
      if (type === 'ignore') return -1;
      if (type === 'wrap') return handle!.fd;
      if (type !== 'pipe' && type !== 'overlapped') return fd!;
      const pair = makePair();
      if (typeof pair === 'number') return (failure ||= pair);
      pairs.push([handle as Pipe, pair[0]]);
      theirs.push(pair[1]);
      return pair[1];
    });
    // Whoever listens later could miss it.
    failure ||= Math.min(listenToSignal(SIGCHLD, lookForEndings), 0);
    const pid = failure || launch({
      file: String(file),
      args: Array.isArray(args) ? args.map(String) : [String(file)],
      env: Array.isArray(env) ? env.map(String) : variablePairs(),
      cwd: typeof cwd === 'string' && cwd ? cwd : undefined,
      isDetached: (flags & Flags.Detached) !== 0,
      files: sources,
    });
    for (const other of theirs) files.close(other);
    // Also without a program, as in libuv: there is nothing to read then.
    for (const [handle, own] of pairs) handle.open(own);
    if (pid < 0) {
      if (!children.size) forgetSignal(SIGCHLD, lookForEndings);
      return pid;
    }
    this.#pid = this.pid = pid;
    this.setActive(true);
    children.set(pid, ({ status, signal }) => {
      this.#pid = 0;
      this.setActive(false);
      if (this.isOpen) callBack(this as any, 'onexit', status, signalName(signal));
    });
    return 0;
  }

  kill(signal: number): number {
    return this.#pid > 0 ? Math.min(call(SYS.kill, this.#pid, signal), 0) : ESRCH;
  }
}

export const makeProcessWrap = () => ({
  Process,
  getEnvPairs: variablePairs,
  constants: { kProcessFlagDetached: 1, kProcessFlagWindowsHide: 2, kProcessFlagWindowsVerbatimArguments: 4 },
});

// --- Children that everything waits for ------------------------------------------------------------------------

interface SyncOptions {
  file: unknown;
  args: unknown;
  cwd?: unknown;
  envPairs?: unknown;
  uid?: unknown;
  gid?: unknown;
  detached?: unknown;
  timeout?: number;
  maxBuffer?: number;
  killSignal?: number;
  stdio: { type: string; readable?: boolean; writable?: boolean; input?: ArrayBufferView; fd?: number }[];
}

/** One of the open files of a child, as seen from here. */
interface SyncPipe {
  fd: number;
  /** What the child can still read. */
  input: Uint8Array | undefined;
  /** What it has written, if anybody wants to know. */
  output: Uint8Array[] | undefined;
}

class SyncProcess {
  readonly #options: SyncOptions;
  #pipes: (SyncPipe | undefined)[] = [];
  #error = 0;
  #pid = 0;
  #ending: Ending | undefined;
  #isKilled = false;
  #size = 0;

  constructor(options: SyncOptions) {
    this.#options = options;
  }

  run(): object {
    if (this.#start()) {
      const { timeout } = this.#options;
      const end = timeout && timeout > 0 ? now() + timeout : Infinity;
      while (!this.#ending || this.#pipes.some((pipe) => pipe && pipe.fd >= 0)) {
        if (now() >= end && !this.#isKilled) this.#fail(-110); // ETIMEDOUT
        this.#ending ??= endingOf(this.#pid);
        this.#exchange(this.#isKilled ? Infinity : end);
      }
    }
    const { status, signal } = this.#ending ?? { status: -1, signal: 0 };
    const hasRun = this.#ending !== undefined;
    return {
      pid: this.#pid,
      ...(this.#error ? { error: this.#error } : {}),
      status: hasRun && !signal ? status : null,
      signal: signal ? signalName(signal) : null,
      output: hasRun ? this.#pipes.map((pipe) => (pipe?.output ? asBuffer(join(pipe.output)) : null)) : null,
    };
  }

  #start(): boolean {
    const { file, args, cwd, envPairs, uid, gid, detached, stdio } = this.#options;
    if (isSet(uid) || isSet(gid)) this.#error = ENOTSUP;
    const theirs: number[] = [];
    const sources = stdio.map(({ type, readable, writable, input, fd }) => {
      this.#pipes.push(undefined);
      if (type === 'ignore') return -1;
      if (type !== 'pipe') return fd!;
      if (readable && isSet(input) && !ArrayBuffer.isView(input)) return (this.#error ||= EINVAL);
      const pair = makePair();
      if (typeof pair === 'number') return (this.#error ||= pair);
      const [own, other] = pair;
      theirs.push(other);
      setNonblocking(own, true);
      this.#pipes[this.#pipes.length - 1] = {
        fd: own,
        input: readable ? bytesOf(input ?? new Uint8Array(0)) : undefined,
        output: writable ? [] : undefined,
      };
      return other;
    });
    const pid = this.#error || launch({
      file: String(file),
      args: Array.isArray(args) ? args.map(String) : [String(file)],
      env: Array.isArray(envPairs) ? envPairs.map(String) : variablePairs(),
      cwd: typeof cwd === 'string' ? cwd : undefined,
      isDetached: Boolean(detached),
      files: sources,
    } satisfies Launch);
    for (const other of theirs) files.close(other);
    if (pid < 0) {
      this.#error = pid;
      this.#closePipes();
      return false;
    }
    this.#pid = pid;
    // Its end shall wake us up.
    listenToSignal(SIGCHLD, ignoreSignal);
    return true;
  }

  /** Waits until a pipe can go on or the child ends, and does what is possible. */
  #exchange(end: number): void {
    const open = this.#pipes.filter((pipe) => pipe !== undefined && pipe.fd >= 0) as SyncPipe[];
    if (this.#ending && !open.length) return;
    open.forEach(({ fd, input, output }, index) => {
      view.setInt32(EVENTS + 8 * index, fd, true);
      view.setUint32(EVENTS + 8 * index + 4, (input ? EPOLLOUT : 0) | (output ? EPOLLIN : 0), true);
    });
    let time = 0;
    if (end !== Infinity) {
      const rest = Math.max(end - now(), 0);
      time = SMALL + 32;
      view.setBigInt64(time, BigInt(Math.floor(rest / 1000)), true);
      view.setBigInt64(time + 8, BigInt(Math.floor((rest % 1000) * 1e6)), true);
    }
    // Its end is a signal.
    view.setInt32(EVENTS + 8 * open.length, signalFd(), true);
    view.setUint32(EVENTS + 8 * open.length + 4, EPOLLIN, true);
    const count = call(SYS.ppoll, EVENTS, open.length + 1, time, 0, 8);
    if (count < 0) {
      // Only a closed door does not go away.
      if (count !== EINTR) this.#ending ??= { status: 0, signal: SIGKILL };
      return;
    }
    const events = open.map((_, index) => view.getUint32(EVENTS + 8 * index + 4, true) >>> 16);
    open.forEach((pipe, index) => {
      const what = events[index]!;
      if (pipe.input && what & (EPOLLOUT | EPOLLERR | EPOLLHUP)) this.#write(pipe);
      if (pipe.fd >= 0 && what & (EPOLLIN | EPOLLERR | EPOLLHUP)) this.#read(pipe);
    });
    takeSignals();
  }

  #write(pipe: SyncPipe): void {
    while (pipe.input!.length) {
      const count = files.write(pipe.fd, pipe.input!, -1);
      if (count === -11) return;
      if (count < 0) {
        // Nobody reads any more. That is no fault.
        if (count !== -32 && count !== -104) this.#error ||= count;
        break;
      }
      pipe.input = pipe.input!.subarray(count);
    }
    pipe.input = undefined;
    call(SYS.shutdown, pipe.fd, 1);
    if (!pipe.output) this.#close(pipe);
  }

  #read(pipe: SyncPipe): void {
    const count = files.read(pipe.fd, chunk, -1);
    if (count === -11 || count === -4) return;
    if (count <= 0) return this.#close(pipe);
    pipe.output?.push(chunk.slice(0, count));
    if (!pipe.output) return;
    this.#size += count;
    const { maxBuffer } = this.#options;
    if (maxBuffer && maxBuffer > 0 && this.#size > maxBuffer) this.#fail(-105); // ENOBUFS
  }

  #fail(error: number): void {
    if (this.#isKilled) return;
    this.#isKilled = true;
    this.#error ||= error;
    if (!this.#ending) {
      const result = call(SYS.kill, this.#pid, this.#options.killSignal || 15);
      if (result < 0 && result !== ESRCH) {
        this.#error = result;
        call(SYS.kill, this.#pid, SIGKILL);
      }
    }
    this.#closePipes();
  }

  #close(pipe: SyncPipe): void {
    if (pipe.fd >= 0) files.close(pipe.fd);
    pipe.fd = -1;
  }

  #closePipes(): void {
    for (const pipe of this.#pipes) if (pipe) this.#close(pipe);
  }
}

const ignoreSignal = (): void => {};
const chunk = new Uint8Array(Math.min(BUFFER_SIZE, 0x1_0000));

function join(parts: Uint8Array[]): Uint8Array {
  if (parts.length === 1) return parts[0]!;
  const all = new Uint8Array(parts.reduce((sum, { length }) => sum + length, 0));
  let at = 0;
  for (const part of parts) {
    all.set(part, at);
    at += part.length;
  }
  return all;
}

export const makeSpawnSync = () => ({
  spawn(options: SyncOptions): object {
    for (const name of ['uid', 'gid'] as const) {
      if (isSet(options[name]) && !Number.isInteger(options[name])) {
        throw codedError(TypeError, 'ERR_INVALID_ARG_TYPE', `options.${name} must be a 32-bit signed integer`);
      }
    }
    return new SyncProcess(options).run();
  },
});

// --- Signals -------------------------------------------------------------------------------------------------------

class Signal extends HandleWrap {
  #signal = 0;
  readonly #tell = (): void => {
    const signal = this.#signal;
    if (signal) callBack(this as any, 'onsignal', signal);
  };

  constructor() {
    super('SIGNALWRAP');
  }

  start(signal: number): number {
    if (signal === this.#signal) return 0;
    if (signal <= 0) return EINVAL;
    this.stop();
    const result = listenToSignal(signal, this.#tell);
    if (result < 0) return result;
    this.#signal = signal;
    this.setActive(true);
    return 0;
  }

  stop(): number {
    if (!this.#signal) return 0;
    forgetSignal(this.#signal, this.#tell);
    this.#signal = 0;
    this.setActive(false);
    return 0;
  }

  protected override release(): void {
    this.stop();
  }
}

export const makeSignalWrap = () => ({ Signal });

