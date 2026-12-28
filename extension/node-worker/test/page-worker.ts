// A browser's `Worker` made from one of Node's, for the scripts from build.ts. They need messages and little else.

import { Worker as Thread } from 'node:worker_threads';

/** Runs before the script, and gives it the names that it expects in a browser. */
const prelude = `
const { parentPort, workerData } = require('node:worker_threads');
const { readFileSync } = require('node:fs');
const { runInThisContext } = require('node:vm');
const real = process;
globalThis.self = globalThis;
self.postMessage = (message, transfer) => parentPort.postMessage(message, transfer);
self.close = () => setImmediate(() => real.exit());
parentPort.on('message', (data) => self.onmessage({ data }));
real.on('uncaughtException', (error) => (self.onerror ? self.onerror(undefined, '', 0, 0, error) : real.exit(1)));
real.on('unhandledRejection', (reason) => self.onunhandledrejection?.({ reason, preventDefault() {} }));
runInThisContext(readFileSync(workerData, 'utf8'), { filename: workerData });
`;

export class PageWorker {
  readonly #thread: Thread;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: ((event: { message: string; preventDefault(): void }) => void) | null = null;

  constructor(file: string) {
    this.#thread = new Thread(prelude, { eval: true, workerData: file, execArgv: [] });
    this.#thread.on('message', (data) => this.onmessage?.({ data }));
    this.#thread.on('error', ({ message }) => this.onerror?.({ message, preventDefault() {} }));
  }

  postMessage(message: unknown, transfer: any[] = []): void {
    this.#thread.postMessage(message, transfer);
  }
  terminate(): void {
    void this.#thread.terminate();
  }
}
