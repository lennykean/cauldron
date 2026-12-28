// A process. Its program is a function in JavaScript, and everything that the
// program does goes through the methods here, so that others can see it: CPU
// time, memory, connections, files, output.

import type { MachineConnection } from '@cauldron/api-client';
import { NetworkError, type Connection, type Endpoint } from '../../../machine/src/gossamer.ts';
import type { ListeningPort } from '../../../machine/src/gossamer.ts';
import { absolute, type Files } from './files.ts';
import type { Container } from './kernel.ts';
import { BrokenPipe, Terminal, type Input, type Output } from './pipes.ts';

/** A program. It returns its exit code, or nothing for 0. */
export type Main = (process: Process) => Promise<number | void>;

/** Thrown inside a program whose process has ended, so that it does nothing more. */
export class Ended extends Error {}

/** A name that nobody knows. */
export class LookupError extends Error {}

export interface User {
  uid: number;
  gid: number;
  name: string;
  home: string;
}

export interface ProcessOptions {
  parent: number;
  user: User;
  env: Record<string, string>;
  cwd: string;
  stdin: Input;
  stdout: Output;
  stderr: Output;
}

export const SIGNALS: Record<string, number> = {
  HUP: 1, INT: 2, QUIT: 3, ILL: 4, TRAP: 5, ABRT: 6, BUS: 7, FPE: 8, KILL: 9, USR1: 10, SEGV: 11, USR2: 12, PIPE: 13,
  ALRM: 14, TERM: 15, CHLD: 17, CONT: 18, STOP: 19, TSTP: 20, TTIN: 21, TTOU: 22, URG: 23, WINCH: 28, IO: 29, SYS: 31,
};
/** They do nothing to a program that has no handler for them. */
const HARMLESS = [SIGNALS.CHLD, SIGNALS.CONT, SIGNALS.URG, SIGNALS.WINCH];

const encoder = new TextEncoder();

export class Process {
  readonly container: Container;
  readonly pid: number;
  parent: number;
  user: User;
  env: Record<string, string>;
  cwd: string;
  stdin: Input;
  stdout: Output;
  stderr: Output;

  /** Short, as in `top`. */
  name = '';
  /** As in `ps`. Programs can change it. */
  command = '';
  args: string[] = [];
  /** When it started. A moment can set it back. */
  started: number;
  threads = 1;
  /** In bytes. */
  memory: number | (() => number) = 900_000;
  readonly listening: ListeningPort[] = [];

  /** What a moment has to keep of the program, and how to go on from it. */
  save: (() => unknown) | null = null;
  load: ((state: any) => void) | null = null;

  /** 128 plus the signal, if one has ended it. */
  readonly exit: Promise<number>;
  #resolveExit: (code: number) => void;
  #hasEnded = false;
  #stopped: PromiseWithResolvers<void> | null = null;
  readonly #handlers = new Map<number, () => void>();
  readonly #waiting = new Set<{ reject: (error: Error) => void; cancel?: () => void }>();
  readonly #cleanups = new Set<() => void>();
  /** CPU time without what runs right now, in milliseconds. */
  #used = 0;
  #idle = 0;
  readonly #work = new Set<{ since: number; time: number }>();

  constructor(container: Container, pid: number, { parent, user, env, cwd, stdin, stdout, stderr }: ProcessOptions) {
    this.container = container;
    this.pid = pid;
    this.parent = parent;
    this.user = user;
    this.env = env;
    this.cwd = cwd;
    this.stdin = stdin;
    this.stdout = stdout;
    this.stderr = stderr;
    this.started = container.kernel.clock.now();
    ({ promise: this.exit, resolve: this.#resolveExit } = Promise.withResolvers<number>());
    stdout.open();
    stderr.open();
  }

  get hasEnded(): boolean {
    return this.#hasEnded;
  }

  get files(): Files {
    return this.container.files;
  }

  /** The terminal that its output goes to. */
  get terminal(): Terminal | null {
    return this.stdout instanceof Terminal ? this.stdout : null;
  }

  get state(): 'running' | 'sleeping' | 'stopped' {
    if (this.#held()) return 'stopped';
    return this.#work.size > 0 ? 'running' : 'sleeping';
  }

  /** CPU time since it started, in milliseconds. */
  get cpu(): number {
    const now = this.#now();
    let used = this.#used + this.#idle * (now - this.started);
    for (const { since, time } of this.#work) used += Math.min(time, now - since);
    return used;
  }

  set cpu(time: number) {
    this.#used += time - this.cpu;
  }

  /** Which part of a CPU it needs while nothing happens. */
  get idle(): number {
    return this.#idle;
  }

  set idle(share: number) {
    const { cpu } = this;
    this.#idle = share;
    this.cpu = cpu;
  }

  get memoryInUse(): number {
    return Math.round(typeof this.memory === 'function' ? this.memory() : this.memory);
  }

  /** A path as this program means it. */
  path(path: string): string {
    return absolute(this.cwd, path);
  }

  // --- Time ----------------------------------------------------------------------

  /** Waits for something, but not longer than the process lives. While it is stopped, it waits on. */
  wait<T>(promise: Promise<T>, cancel?: () => void): Promise<T> {
    if (this.#hasEnded) {
      cancel?.();
      promise.catch(() => {});
      return Promise.reject(new Ended());
    }
    return new Promise((resolve, reject) => {
      const entry = { reject, cancel };
      this.#waiting.add(entry);
      const goOn = (action: () => void) => {
        const held = this.#hasEnded ? null : this.#held();
        if (held) return void held.promise.then(() => goOn(action));
        this.#waiting.delete(entry);
        action();
      };
      promise.then((value) => goOn(() => resolve(value)), (error) => goOn(() => reject(error)));
    });
  }

  sleep(time: number): Promise<void> {
    const { promise, resolve } = Promise.withResolvers<void>();
    return this.wait(promise, this.container.kernel.clock.after(time, resolve));
  }

  /** Uses a CPU for this many milliseconds. With a limit for the container, it takes longer. */
  async work(time: number): Promise<void> {
    const cpus = (this.container.spec.limits.nanoCpus ?? 0) / 1e9 || 1;
    const work = { since: this.#now(), time };
    this.#work.add(work);
    try {
      await this.sleep(time / Math.min(1, cpus));
    } finally {
      this.#work.delete(work);
      this.#used += time;
    }
  }

  // --- Output and input ----------------------------------------------------------

  print(data: string | Uint8Array): Promise<void> {
    return this.wait(this.stdout.write(typeof data === 'string' ? encoder.encode(data) : data));
  }

  complain(text: string): Promise<void> {
    return this.wait(this.stderr.write(encoder.encode(text)));
  }

  read(): Promise<Uint8Array | null> {
    return this.wait(this.stdin.read());
  }

  // --- Processes -----------------------------------------------------------------

  /** Runs a function as this process. When it returns, the process ends. */
  run(main: Main): void {
    main(this).then(
      (code) => this.end(code ?? 0),
      async (error) => {
        if (this.#hasEnded || error instanceof Ended) return;
        if (error instanceof BrokenPipe) return this.end(128 + SIGNALS.PIPE!);
        await this.complain(`${this.name}: ${error instanceof Error ? error.message : error}\n`).catch(() => {});
        this.end(1);
      },
    );
  }

  /** Something that goes on next to the rest of the program. A connection that breaks is no problem. */
  background(task: Promise<unknown>): void {
    task.catch(async (error) => {
      if (this.#hasEnded || error instanceof Ended || error instanceof NetworkError || error instanceof BrokenPipe) return;
      await this.complain(`${this.name}: ${error?.stack ?? error}\n`).catch(() => {});
    });
  }

  /** A copy of this process that runs `main`. */
  fork(main: Main, changes: Partial<ProcessOptions> = {}): Process {
    const { user, env, cwd, stdin, stdout, stderr, name, command, args, memory } = this;
    const child = this.container.addProcess({ parent: this.pid, user, env: { ...env }, cwd, stdin, stdout, stderr, ...changes });
    Object.assign(child, { name, command, args, memory: typeof memory === 'function' ? memory() : memory });
    child.run(main);
    return child;
  }

  /** Starts another program. Throws a `RuntimeError` if it is not there. */
  spawn(args: string[], changes: Partial<ProcessOptions> = {}): Process {
    // The shell says that there is no such program, and so there is no process either.
    const env = changes.env ?? this.env;
    this.container.findProgram(args, env, changes.cwd ?? this.cwd);
    return this.fork((child) => child.exec(args), changes);
  }

  /** Becomes another program, and returns its exit code. */
  async exec(args: string[]): Promise<number> {
    const { name, main, args: complete } = this.container.findProgram(args, this.env, this.cwd);
    this.name = name;
    this.args = complete;
    this.command = complete.join(' ');
    this.threads = 1;
    this.memory = 900_000;
    this.#handlers.clear();
    this.container.kernel.report({ type: 'exec', container: this.container.id, pid: this.pid, name, command: this.command });
    await this.sleep(1);
    return (await main(this)) ?? 0;
  }

  /** Signal 9 always ends it. Process 1 ignores what it has no handler for, as in Linux. */
  signal(signal: number): void {
    if (this.#hasEnded) return;
    if (signal === SIGNALS.CONT) {
      this.#stopped?.resolve();
      this.#stopped = null;
    }
    const handler = this.#handlers.get(signal);
    if (signal === SIGNALS.KILL) this.end(128 + signal);
    else if (signal === SIGNALS.STOP) this.#stopped ??= Promise.withResolvers();
    else if (handler) handler();
    else if (this.pid !== 1 && !HARMLESS.includes(signal)) this.end(128 + signal);
  }

  on(signals: (keyof typeof SIGNALS)[], handler: () => void): void {
    for (const signal of signals) this.#handlers.set(SIGNALS[signal]!, handler);
  }

  end(code: number): void {
    if (this.#hasEnded) return;
    this.#hasEnded = true;
    this.#stopped?.resolve();
    for (const { reject, cancel } of this.#waiting) {
      cancel?.();
      reject(new Ended());
    }
    this.#waiting.clear();
    for (const cleanup of this.#cleanups) cleanup();
    this.stdout.close();
    this.stderr.close();
    this.container.processEnded(this, code);
    this.#resolveExit(code);
  }

  // --- Network -------------------------------------------------------------------

  /** Waits for connections. `worker` is the process that gets the next one, if it is another one. */
  listen(port: number, serve: (socket: Socket, process: Process) => Promise<void>, { address = '0.0.0.0', worker }: { address?: string; worker?: () => Process | undefined } = {}): void {
    const { network } = this.container.kernel;
    const { id } = this.container;
    if (network.listening(id).some((other) => other.protocol === 'tcp' && other.port === port)) throw new NetworkError('EADDRINUSE');
    const entry: ListeningPort = { protocol: 'tcp', address, port };
    this.listening.push(entry);
    this.#cleanups.add(network.addListener(id, entry, (connection) => (worker?.() ?? this).#serve(connection, serve, 'tcp')));
  }

  /** Waits for connections to a socket file. */
  listenUnix(path: string, serve: (socket: Socket, process: Process) => Promise<void>, { worker }: { worker?: () => Process | undefined } = {}): void {
    const { sockets } = this.container;
    sockets.set(path, (connection) => (worker?.() ?? this).#serve(connection, serve, 'unix'));
    this.#cleanups.add(() => void sockets.delete(path));
  }

  /** `host` is a name or an address. */
  async connect(host: string, port: number): Promise<Socket> {
    const { connection, record } = await this.wait(this.container.kernel.connect(this, await this.lookup(host), port));
    return this.#adopt(connection, record, 'client');
  }

  async connectUnix(path: string): Promise<Socket> {
    return this.#adopt(this.container.kernel.connectUnix(this, path));
  }

  /** The address of a name. */
  async lookup(name: string): Promise<string> {
    if (/^[\d.]+$|:/.test(name)) return name;
    if (name === 'localhost' || name === '') return '127.0.0.1';
    if (name === this.container.spec.hostname) return this.container.spec.networks[0]?.address ?? '127.0.0.1';
    const { network, random, outside } = this.container.kernel;
    const addresses = network.resolve(this.container.id, name);
    if (addresses.length > 0) return addresses[random.integer(0, addresses.length - 1)]!;
    const address = await this.wait(outside.lookup(this.container.id, name));
    if (!address) throw new LookupError(name);
    return address;
  }

  #serve(connection: Connection, serve: (socket: Socket, process: Process) => Promise<void>, protocol: 'tcp' | 'unix'): void {
    if (this.#hasEnded) return connection.reset();
    const record = this.container.kernel.accepted(connection, this, protocol);
    const socket = this.#adopt(connection, record, 'server');
    this.background(serve(socket, this).finally(() => socket.close()));
  }

  #adopt(connection: Connection, record?: MachineConnection, side?: 'client' | 'server'): Socket {
    const socket = new Socket(connection, this, record, side);
    const close = () => socket.close();
    this.#cleanups.add(close);
    void connection.closed.then(() => this.#cleanups.delete(close));
    return socket;
  }

  // -------------------------------------------------------------------------------

  #now(): number {
    return this.container.kernel.clock.now();
  }

  #held(): PromiseWithResolvers<void> | null {
    return this.container.paused ?? this.#stopped;
  }
}

/** One end of a connection, for a program. */
export class Socket {
  readonly local: Endpoint;
  readonly remote: Endpoint;
  readonly #connection: Connection;
  readonly #process: Process;
  /** Only at one end, so that nothing is counted twice: the one that accepted the connection, if it is in a container. */
  readonly #record: MachineConnection | undefined;
  readonly #isServer: boolean;
  readonly #reader: ReadableStreamDefaultReader<Uint8Array>;
  readonly #writer: WritableStreamDefaultWriter<Uint8Array>;
  #isClosed = false;
  #isOver = false;
  /** When both directions have ended. */
  readonly closed: Promise<void>;

  constructor(connection: Connection, process: Process, record?: MachineConnection, side: 'client' | 'server' = 'client') {
    this.local = connection.local;
    this.remote = connection.remote;
    this.#connection = connection;
    this.#process = process;
    this.#record = record;
    this.#isServer = side === 'server';
    this.#reader = connection.readable.getReader();
    this.#writer = connection.writable.getWriter();
    this.#writer.closed.catch(() => {});
    this.#reader.closed.catch(() => {});
    this.closed = connection.closed.then(() => void (this.#isOver = true));
  }

  /** The next piece, or null when the other side has ended. */
  async read(): Promise<Uint8Array | null> {
    const { value } = await this.#process.wait(this.#reader.read());
    if (value) this.#count(this.#isServer ? 'sent' : 'received', value.length);
    return value ?? null;
  }

  async write(data: Uint8Array | string): Promise<void> {
    const bytes = typeof data === 'string' ? encoder.encode(data) : data;
    if (bytes.length === 0) return;
    if (this.#isClosed || this.#isOver) throw new NetworkError('ECONNRESET');
    this.#count(this.#isServer ? 'received' : 'sent', bytes.length);
    await this.#process.wait(this.#writer.write(bytes));
  }

  /** Nothing more comes from this side. The other one can go on. */
  end(): void {
    if (this.#isClosed) return;
    this.#isClosed = true;
    this.#writer.close().catch(() => {});
  }

  close(): void {
    // The other side may never read what is left. Then the connection breaks, as in Linux.
    if ((this.#writer.desiredSize ?? 1) <= 0) this.#connection.reset();
    this.end();
    this.#reader.cancel().catch(() => {});
  }

  #count(direction: 'sent' | 'received', bytes: number): void {
    if (this.#record) this.#process.container.kernel.count(this.#record, direction, bytes);
  }
}
