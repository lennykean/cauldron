// `child_process`: programs in the container.

import { Buffer } from 'buffer';
import { EventEmitter } from 'events';
import { Readable, Writable } from 'stream';
import { getHost, systemError, type ForkedProgram, type Program } from '../host.ts';
import { process } from './process.ts';

export interface SpawnOptions {
  cwd?: string | URL;
  env?: Record<string, string | undefined | null>;
  shell?: boolean | string;
  /** What is not `pipe` leads nowhere. `null` in the place of a stream says so, as in Node. */
  stdio?: string | (string | number | null | undefined)[];
  signal?: AbortSignal;
}

export interface ForkOptions extends SpawnOptions {
  execArgv?: string[];
  silent?: boolean;
}

/**
 * Node knows the number of a process when `spawn` returns, and code uses it to end the process later. Here it is only
 * known after a while, so these numbers stand for it. They are higher than those of real processes.
 */
const programs = new Map<number, Program>();
let nextPid = 100_000_000;

export class ChildProcess extends EventEmitter {
  readonly pid = nextPid++;
  readonly stdin: Writable | null;
  readonly stdout: Readable | null;
  readonly stderr: Readable | null;
  readonly stdio: [Writable | null, Readable | null, Readable | null];
  readonly spawnfile: string;
  readonly spawnargs: string[];
  /** Whether messages can go to the program and back. */
  connected = false;
  exitCode: number | null = null;
  signalCode: string | null = null;
  killed = false;
  readonly #program: Program;

  constructor(command: string, args: readonly string[], { stdio, signal }: Pick<SpawnOptions, 'stdio' | 'signal'>, program: Program) {
    super();
    this.#program = program;
    this.spawnfile = command;
    this.spawnargs = [command, ...args];
    const isPipe = (descriptor: number) => (Array.isArray(stdio) ? stdio[descriptor] ?? 'pipe' : stdio ?? 'pipe') === 'pipe';
    this.stdin = isPipe(0) ? toWritable(program.stdin) : letGo(program.stdin.close());
    this.stdout = isPipe(1) ? toReadable(program.stdout) : letGo(program.stdout.cancel());
    this.stderr = isPipe(2) ? toReadable(program.stderr) : letGo(program.stderr.cancel());
    this.stdio = [this.stdin, this.stdout, this.stderr];
    programs.set(this.pid, this.#program);
    signal?.addEventListener('abort', () => this.kill(), { once: true });
    queueMicrotask(() => this.emit('spawn'));
    this.#program.ended.then(
      ({ code, signal: name }) => {
        [this.exitCode, this.signalCode] = [name ? null : code, name];
        this.#finish();
        this.emit('exit', this.exitCode, name);
        // Output that has arrived is still on its way through the streams.
        void Promise.all([whenEnded(this.stdout), whenEnded(this.stderr)]).then(() => this.emit('close', this.exitCode, name));
      },
      (error) => {
        this.#finish();
        this.emit('error', Object.assign(systemError((error as { code?: string }).code ?? 'EIO', `spawn ${command}`, command), { spawnargs: args, cause: error }));
      },
    );
  }

  #finish(): void {
    programs.delete(this.pid);
    this.stdin?.destroy();
    this.disconnect();
  }

  kill(signal: string | number = 'SIGTERM'): boolean {
    if (this.exitCode !== null || this.signalCode !== null) return false;
    if (signal !== 0) {
      this.#program.kill(String(signal));
      this.killed = true;
    }
    return true;
  }

  ref(): void {}
  unref(): void {}
  disconnect(): void {
    if (!this.connected) return;
    this.connected = false;
    this.emit('disconnect');
  }
}

/** What `fork` returns. */
export class ForkedProcess extends ChildProcess {
  readonly #program: ForkedProgram;

  constructor(script: string, args: readonly string[], options: SpawnOptions, program: ForkedProgram) {
    super(process.execPath, [script, ...args], options, program);
    this.#program = program;
    this.connected = true;
    program.onMessage((message) => this.connected && this.emit('message', message));
  }

  send(message: unknown, ...rest: unknown[]): boolean {
    const callback = rest.find((arg) => typeof arg === 'function') as ((error: Error | null) => void) | undefined;
    const problem = this.connected ? null : Object.assign(new Error('Channel closed'), { code: 'ERR_IPC_CHANNEL_CLOSED' });
    if (!problem) this.#program.send(message);
    if (callback) queueMicrotask(() => callback(problem));
    else if (problem) queueMicrotask(() => this.emit('error', problem));
    return !problem;
  }
}

/** The options as a host takes them. */
function settle({ cwd, env = process.env }: SpawnOptions): { cwd?: string; env: Record<string, string> } {
  const variables = Object.entries(env).filter(([, value]) => value !== undefined && value !== null) as [string, string][];
  return { cwd: cwd instanceof URL ? decodeURIComponent(cwd.pathname) : cwd, env: Object.fromEntries(variables) };
}

const start = (command: string, args: readonly string[], options: SpawnOptions) => new ChildProcess(command, args, options, getHost().spawn(command, args, settle(options)));

/** For a stream that nobody wants. A program would wait if nobody took its output. */
function letGo(ending: Promise<unknown>): null {
  ending.catch(() => {});
  return null;
}

function toReadable(stream: ReadableStream<Uint8Array>): Readable {
  const reader = stream.getReader();
  return new Readable({
    read() {
      reader.read().then(
        ({ value, done }) => this.push(done ? null : Buffer.from(value.buffer, value.byteOffset, value.byteLength)),
        () => this.push(null),
      );
    },
    destroy(error, done) {
      reader.cancel().catch(() => {});
      done(error);
    },
  });
}

function toWritable(stream: WritableStream<Uint8Array>): Writable {
  const writer = stream.getWriter();
  writer.closed.catch(() => {});
  return new Writable({
    write(data, _encoding, done) {
      writer.write(data).then(() => done(), done);
    },
    final(done) {
      writer.close().then(() => done(), () => done());
    },
    destroy(error, done) {
      writer.close().catch(() => {});
      done(error);
    },
  });
}

const whenEnded = (stream: Readable | null) => (!stream || stream.readableEnded || stream.destroyed ? undefined : new Promise((resolve) => stream.once('close', resolve).once('end', resolve)));

export function spawn(command: string, ...rest: unknown[]): ChildProcess {
  const args = Array.isArray(rest[0]) ? (rest[0] as string[]) : [];
  const options = ((Array.isArray(rest[0]) ? rest[1] : rest[0]) ?? {}) as SpawnOptions;
  if (!options.shell) return start(command, args, options);
  const shell = typeof options.shell === 'string' ? options.shell : '/bin/sh';
  return start(shell, ['-c', [command, ...args].join(' ')], options);
}

export function fork(script: string | URL, ...rest: unknown[]): ForkedProcess {
  const host = getHost();
  if (!host.fork) throw systemError('ENOSYS', `fork ${script}`);
  const args = Array.isArray(rest[0]) ? (rest[0] as string[]) : [];
  const options = ((Array.isArray(rest[0]) ? rest[1] : rest[0]) ?? {}) as ForkOptions;
  const file = script instanceof URL ? decodeURIComponent(script.pathname) : script;
  // Node gives the program the outputs of the one that starts it, unless somebody wants to read them.
  const stdio = options.stdio ?? (options.silent ? 'pipe' : 'inherit');
  return new ForkedProcess(file, args, { ...options, stdio }, host.fork(file, args, { ...settle(options), execArgv: options.execArgv ?? process.execArgv }));
}

type Callback = (error: Error | null, stdout: string, stderr: string) => void;

export function execFile(command: string, ...rest: unknown[]): ChildProcess {
  const callback = rest.find((arg) => typeof arg === 'function') as Callback | undefined;
  const args = Array.isArray(rest[0]) ? (rest[0] as string[]) : [];
  const options = (rest.find((arg) => arg && typeof arg === 'object' && !Array.isArray(arg)) ?? {}) as SpawnOptions & { timeout?: number };
  const child = spawn(command, args, { ...options, stdio: 'pipe' });
  const [stdout, stderr] = [collect(child.stdout!), collect(child.stderr!)];
  const timer = options.timeout ? globalThis.setTimeout(() => child.kill(), options.timeout) : undefined;
  child.once('error', (error) => callback?.(error, '', ''));
  child.once('close', (code: number | null, signal: string | null) => {
    globalThis.clearTimeout(timer);
    const error = code === 0 ? null : Object.assign(new Error(`Command failed: ${child.spawnargs.join(' ')}\n${stderr()}`), { code, signal, killed: child.killed, stdout: stdout(), stderr: stderr() });
    callback?.(error, stdout(), stderr());
  });
  return child;
}

export function exec(command: string, ...rest: unknown[]): ChildProcess {
  const options = (rest.find((arg) => arg && typeof arg === 'object') ?? {}) as SpawnOptions;
  return execFile(command, { ...options, shell: options.shell ?? true }, rest.find((arg) => typeof arg === 'function'));
}

function collect(stream: Readable): () => string {
  const pieces: Buffer[] = [];
  stream.on('data', (piece: Buffer) => pieces.push(piece));
  return () => Buffer.concat(pieces).toString();
}

// `util.promisify` finds these.
const custom = Symbol.for('nodejs.util.promisify.custom');
const toPromise = (run: (...args: any[]) => ChildProcess) => (...args: unknown[]) =>
  new Promise((resolve, reject) => run(...args, (error: Error | null, stdout: string, stderr: string) => (error ? reject(error) : resolve({ stdout, stderr }))));
Object.assign(execFile, { [custom]: toPromise(execFile) });
Object.assign(exec, { [custom]: toPromise(exec) });

/** What `spawnSync` can do here. Each entry gets the arguments and says whether this was for it. */
const replies: ((command: string, args: readonly string[]) => boolean)[] = [];
export function answerSync(reply: (command: string, args: readonly string[]) => boolean): void {
  replies.push(reply);
}

/** Nobody can wait for the container here. What somebody has an answer for goes on in the background. */
export function spawnSync(command: string, args: readonly string[] = []) {
  if (replies.some((reply) => reply(command, args))) return { pid: 0, status: 0, signal: null, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), output: [] };
  return { pid: 0, status: null, signal: null, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), output: [], error: systemError('ENOSYS', `spawnSync ${command}`) };
}
export function execFileSync(command: string): never {
  throw systemError('ENOSYS', `spawnSync ${command}`);
}
export const execSync = execFileSync;

/** Ends what `spawn` has started, or a process of the container, with everything below it. */
export async function killTree(pid: number, signal: string): Promise<void> {
  const program = programs.get(pid);
  await getHost().killTree(program ? await program.pid : pid, signal);
}

export default { ChildProcess, spawn, exec, execFile, spawnSync, execSync, execFileSync, fork };
