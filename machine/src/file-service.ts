// The kernel thread's side of the files worker: starts it when somebody needs it for the
// first time, and tells it which files to show. See "File methods" in docs/machine.md.

import type { FilesAddresses, FilesStart, ViewSpec } from './files-worker.ts';
import type { Kernel } from './kernel.ts';
import { NotLoaded, type Platform, type WorkerHandle } from './platform.ts';
import { Caller } from './rpc.ts';

export interface ServiceOptions {
  base: string;
  module: WebAssembly.Module;
  /** For the clock. */
  started: number;
  onPanic(text: string): void;
  onLog(text: string): void;
}

const START_SIZE = 8;

/** Shared words for `hold`. A 1 in the first opens the gate. The others are for the kernel's new memory. */
export const GATE = { IS_OPEN: 0, THREAD: 1, STACK: 2, SIZE: 3 };

export class FileService {
  readonly #platform: Platform;
  readonly #kernel: Kernel;
  readonly #options: ServiceOptions;
  #running: { worker: WorkerHandle; caller: Caller } | null = null;
  /** Set while the worker stands still. */
  #gate: { words: Int32Array; isOver: boolean } | null = null;

  constructor(platform: Platform, kernel: Kernel, options: ServiceOptions) {
    this.#platform = platform;
    this.#kernel = kernel;
    this.#options = options;
  }

  get #caller(): Caller {
    this.#running ??= this.#start();
    return this.#running.caller;
  }

  #prepare(): FilesAddresses {
    const { host, memory } = this.#kernel;
    const [thread, stack] = this.#kernel.with(START_SIZE, (address) => {
      this.#kernel.check(host.prepare_files(address), 'The files worker');
      return new Uint32Array(memory.buffer, address, START_SIZE / 4).slice();
    });
    return { thread, stack };
  }

  #start(): { worker: WorkerHandle; caller: Caller } {
    const { base, module, started, onPanic, onLog } = this.#options;
    const worker = this.#platform.startWorker('files-worker', { name: 'files', base });
    worker.onError((error) => {
      if (!(error instanceof NotLoaded)) return onPanic(error.stack ?? String(error));
      // It has not touched anything yet, so the next one who needs it can try again.
      caller.fail(error);
      worker.terminate();
      if (this.#running?.worker === worker) this.#running = null;
    });
    worker.post({ module, memory: this.#kernel.memory, started, ...this.#prepare() } satisfies FilesStart);
    const caller = new Caller(worker, (news, value) => {
      if (news === 'log') onLog(value);
      else if (news === 'panic') onPanic(value);
    });
    return { worker, caller };
  }

  /** Opens as many views of the same files. `place` names whose files they show. */
  open(place: string, spec: ViewSpec, count: number): Promise<number[]> {
    return this.#caller.call('open', place, spec, count);
  }

  /** Closes all views of a place. Nobody uses its files any more after that. */
  async leave(place: string): Promise<void> {
    await this.#running?.caller.call('leave', place);
  }

  /** Whoever follows the files of a place has to begin again. */
  async renew(place: string): Promise<void> {
    await this.#running?.caller.call('renew', place);
  }

  /** A port for calling the methods that are for everybody. */
  async connect(): Promise<MessagePort> {
    const { port1, port2 } = new MessageChannel();
    await this.#caller.callAndGive([port1], 'connect', port1);
    return port2;
  }

  /**
   * When this resolves, the worker does not touch the kernel's memory until `goOn`. With `isOver`, that
   * becomes the memory of another moment. Then everything that somebody does here ends with an error.
   */
  async hold(isOver: boolean): Promise<void> {
    if (!this.#running) return;
    const words = new Int32Array(new SharedArrayBuffer(4 * GATE.SIZE));
    this.#gate = { words, isOver };
    await this.#running.caller.call('hold', words, isOver);
  }

  goOn(): void {
    if (!this.#gate) return;
    const { words, isOver } = this.#gate;
    this.#gate = null;
    if (isOver) {
      const { thread, stack } = this.#prepare();
      words[GATE.THREAD] = thread;
      words[GATE.STACK] = stack;
    }
    Atomics.store(words, GATE.IS_OPEN, 1);
    Atomics.notify(words, GATE.IS_OPEN);
  }

  /** Releases `hold` and waits until the files worker has finished reattaching to kernel memory. */
  async goOnAndWait(): Promise<void> {
    this.goOn();
    await this.#running?.caller.call('ready');
  }

  /** Ends the worker, whatever it does. */
  stop(): void {
    this.#running?.worker.terminate();
    this.#running?.caller.fail(new Error('The machine was stopped'));
  }
}
