// `worker_threads`. The scripts run in the same thread, one message at a time, because only this one reaches the
// container. bundle.ts says which scripts there are.

import { EventEmitter } from 'events';
import { requireModule, workers } from 'node-api:workers';

class Port extends EventEmitter {
  other!: Port;

  postMessage(message: unknown): void {
    const copy = structuredClone(message);
    queueMicrotask(() => this.other.emit('message', copy));
  }
  close(): void {
    this.emit('close');
  }
  start(): void {}
  ref(): void {}
  unref(): void {}
}

export class Worker extends EventEmitter {
  readonly threadId = 1;
  readonly #port = new Port();

  constructor(file: string | URL, { workerData }: { workerData?: unknown } = {}) {
    super();
    const inside = new Port();
    this.#port.other = inside;
    inside.other = this.#port;
    this.#port.on('message', (message) => this.emit('message', message));
    const name = String(file).replace(/^.*\//, '');
    queueMicrotask(() => {
      try {
        const run = workers[name];
        if (!run) throw new Error(`Cannot find module '${file}'`);
        const own = { isMainThread: false, parentPort: inside, workerData, threadId: 1, Worker };
        run((module) => (/^(node:)?worker_threads$/.test(module) ? own : requireModule(module)));
        this.emit('online');
      } catch (error) {
        this.emit('error', error);
      }
    });
  }

  postMessage(message: unknown): void {
    this.#port.postMessage(message);
  }
  async terminate(): Promise<number> {
    this.#port.removeAllListeners();
    return 0;
  }
  ref(): void {}
  unref(): void {}
}

export const isMainThread = true;
export const parentPort = null;
export const workerData = undefined;
export const threadId = 0;
const { MessageChannel: Channel, MessagePort: WebPort } = globalThis;
export { Channel as MessageChannel, WebPort as MessagePort };

export default { Worker, isMainThread, parentPort, workerData, threadId, MessageChannel: Channel, MessagePort: WebPort };
