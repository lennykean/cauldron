// What Node has without an import. bundle.ts puts these in the place of the globals in code for Node.

import { Buffer } from 'buffer';
import { getHost } from './host.ts';
import { process } from './modules/process.ts';

export { Buffer, process };
export const global = globalThis;

/** Node's timers are objects, and code for Node calls `unref` on them. */
class Timer {
  readonly #id: number;
  readonly #stop: (id: number) => void;
  readonly #again: () => number;

  constructor(start: () => number, stop: (id: number) => void) {
    this.#id = start();
    this.#stop = stop;
    this.#again = start;
  }

  ref(): this {
    return this;
  }

  unref(): this {
    return this;
  }

  hasRef(): boolean {
    return true;
  }

  refresh(): this {
    this.close();
    return Object.assign(this, new Timer(this.#again, this.#stop));
  }

  close(): void {
    this.#stop(this.#id);
  }

  [Symbol.toPrimitive](): number {
    return this.#id;
  }

  [Symbol.dispose](): void {
    this.close();
  }
}

type Callback = (...args: any[]) => void;

/** The browser's own, also after a worker has put ours in their place. */
const [startTimeout, startInterval, stop] = [globalThis.setTimeout, globalThis.setInterval, globalThis.clearTimeout].map((run) => run.bind(globalThis)) as [typeof globalThis.setTimeout, typeof globalThis.setInterval, typeof globalThis.clearTimeout];

export const setTimeout = (callback: Callback, ms?: number, ...args: unknown[]) => new Timer(() => startTimeout(callback, ms, ...args) as unknown as number, stop);
export const setInterval = (callback: Callback, ms?: number, ...args: unknown[]) => new Timer(() => startInterval(callback, ms, ...args) as unknown as number, stop);

function clear(timer: Timer | number | undefined | null): void {
  if (timer instanceof Timer) timer.close();
  else if (timer !== undefined && timer !== null) stop(timer as number);
}
export const clearTimeout = clear;
export const clearInterval = clear;

/**
 * `setTimeout` of a browser waits for at least 4 ms after a few times, and a debugger calls this for every message.
 * So the turns come from a message channel.
 */
const waiting: { run: () => void; isCleared: boolean }[] = [];
const { port1, port2 } = new MessageChannel();
port1.onmessage = () => {
  const next = waiting.shift();
  if (next && !next.isCleared) next.run();
};
// For tests in Node, which would wait for the port.
(port1 as { unref?(): void }).unref?.();

export function setImmediate(callback: Callback, ...args: unknown[]) {
  const turn = { run: () => callback(...args), isCleared: false, ref: () => turn, unref: () => turn, hasRef: () => true };
  waiting.push(turn);
  port2.postMessage(null);
  return turn;
}

export function clearImmediate(turn: { isCleared: boolean } | undefined): void {
  if (turn) turn.isCleared = true;
}

export { getHost };
