// The part of the stand-in kernel that runs in the page: it starts workers,
// keeps the list of processes and sends signals.
import * as L from './layout.js';

export class Kernel {
  memory = new WebAssembly.Memory({ initial: L.KERNEL_PAGES, maximum: L.KERNEL_PAGES, shared: true });
  flags = new WebAssembly.Memory({ initial: 1, maximum: 1, shared: true });
  words = new Int32Array(this.memory.buffer, 0, L.BLOCK / 4);
  processes = new Map();
  spares = [];

  constructor({ spares = 0 } = {}) {
    Atomics.store(this.words, L.NEXT_PID, 1);
    for (let i = 0; i < spares; i++) this.spares.push(this.#worker());
  }

  #worker() {
    const worker = new Worker(new URL('./process-worker.js', import.meta.url), { type: 'module' });
    worker.ready = new Promise((resolve) => worker.addEventListener('message', resolve, { once: true }));
    return worker;
  }

  /** Waits until the spare workers can start a process at once. */
  ready() {
    return Promise.all(this.spares.map((worker) => worker.ready));
  }

  start(module, { args } = {}) {
    return this.#run(module, Atomics.add(this.words, L.NEXT_PID, 1), { args });
  }

  /** Continues a saved process, as a new process. */
  restore(module, snapshot) {
    return this.#run(module, Atomics.add(this.words, L.NEXT_PID, 1), { snapshot });
  }

  #run(module, pid, { snapshot, forkResult, startedAt, args, parent = 0 }) {
    if (pid > L.MAX_PID) throw new Error('too many processes for the stand-in kernel');
    const worker = this.spares.shift() ?? this.#worker();
    const process = new KernelProcess(this, worker, module, pid, parent);
    this.processes.set(pid, process);
    L.blockWords(this.memory, pid).fill(0);
    Atomics.store(new Uint8Array(this.flags.buffer, L.flagOffset(pid), 1), 0, 0);
    worker.postMessage(
      {
        type: 'start', module, pid, kernelMemory: this.memory, flagsMemory: this.flags,
        snapshot, forkResult, startedAt, args,
      },
      snapshot ? [snapshot.memory, snapshot.stack, snapshot.globals] : []);
    return process;
  }

  fork(parent, { pid, snapshot, startedAt }) {
    parent.children.add(pid);
    parent.forks.push({ ...snapshot.times, stackBytes: snapshot.stack.byteLength, memoryBytes: snapshot.memory.byteLength });
    this.#run(parent.module, pid, { snapshot, forkResult: 0, startedAt, parent: parent.pid });
  }

  stopAll() {
    for (const process of this.processes.values()) process.worker.terminate();
    for (const worker of this.spares) worker.terminate();
  }
}

class KernelProcess {
  output = '';
  children = new Set();
  dead = [];
  waiting = false;
  forks = [];
  forkTimes = [];
  #events = new EventTarget();

  constructor(kernel, worker, module, pid, parent) {
    Object.assign(this, { kernel, worker, module, pid, parent });
    this.words = L.blockWords(kernel.memory, pid);
    this.started = this.next('started');
    this.exited = this.next('exit').then(({ code }) => code);
    worker.addEventListener('message', ({ data }) => this.#message(data));
    worker.addEventListener('error', (event) => {
      this.output += `worker error: ${event.message}\n`;
      this.#message({ type: 'exit', code: 139 });
    });
  }

  next(type) {
    return new Promise((resolve) =>
      this.#events.addEventListener(type, (event) => resolve(event.detail), { once: true }));
  }

  #message(data) {
    if (data.type === 'started') {
      this.flag = data.flag;
      if (this.wanted) this.#raiseFlag();
    }
    if (data.type === 'output') this.output += data.text;
    if (data.type === 'fork') this.kernel.fork(this, data);
    if (data.type === 'forked') this.forkTimes.push(data);
    if (data.type === 'wait') {
      this.waiting = true;
      this.#reap();
    }
    if (data.type === 'exit') {
      this.worker.terminate();
      const parent = this.kernel.processes.get(this.parent);
      parent?.dead.push({ pid: this.pid, code: data.code });
      parent?.children.delete(this.pid);
      parent?.#reap();
    }
    this.#events.dispatchEvent(new CustomEvent(data.type, { detail: data }));
  }

  /** Hands a dead child to a waiting parent. */
  #reap() {
    if (!this.waiting || (!this.dead.length && this.children.size)) return;
    const child = this.dead.shift();
    this.waiting = false;
    this.words[L.CHILD_PID] = child?.pid ?? 0;
    this.words[L.CHILD_CODE] = child?.code ?? 0;
    Atomics.store(this.words, L.WAIT, 1);
    Atomics.notify(this.words, L.WAIT);
  }

  /** Waits until the program has printed `text`. */
  async printed(text) {
    while (!this.output.includes(text)) {
      const ended = await Promise.race([
        this.next('output').then(() => false), this.exited.then(() => true)]);
      if (ended && !this.output.includes(text)) {
        throw new Error(`the program ended without printing "${text}": ${this.output}`);
      }
    }
  }

  // --- What the kernel can do to a running program

  #raiseFlag() {
    this.wanted = true;
    if (this.flag) Atomics.store(this.flag, 0, 1);
  }

  signal(number) {
    Atomics.or(this.words, L.SIGNALS, 1 << number);
    this.#raiseFlag();
  }

  stop() {
    const stopped = this.next('stopped');
    Atomics.store(this.words, L.STOP, 1);
    this.#raiseFlag();
    return stopped;
  }

  continue() {
    const continued = this.next('continued');
    Atomics.store(this.words, L.STOP, 0);
    Atomics.notify(this.words, L.STOP);
    return continued;
  }

  /** Saves the state and ends the worker. Returns null if the program ends first. */
  async save() {
    const saved = Promise.race([this.next('saved'), this.exited.then(() => null)]);
    Atomics.store(this.words, L.SAVE, 1);
    this.#raiseFlag();
    const result = await saved;
    this.worker.terminate();
    return result && result.snapshot;
  }

  /** Ends the program at once, like SIGKILL. */
  kill() {
    this.worker.terminate();
    this.#message({ type: 'exit', code: 137 });
  }
}
