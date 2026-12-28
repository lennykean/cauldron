// Who got no memory, because all programs of the page together have as much as they may have, or because the browser
// gives no more. People can see it in the live view, since programs only say "Out of memory".

import type { Refusal } from './types.ts';

/** A program that wants more memory, or a container that wants its first one. The numbers are the kernel's. */
export interface Asking {
  container: number;
  what: Refusal['what'];
  /** The memory of the process that asks, or of the parent of a new one. 0 if nobody knows. */
  memory: number;
  /** In bytes. 0 for a new process. */
  asked: number;
}

type Named = Pick<Refusal, 'pid' | 'program'>;

export class Refusals {
  readonly #nameOf: (asking: Asking) => Named | undefined;
  /** Whoever asks waits a while. Many programs end as soon as they hear that there is nothing. */
  readonly #waiting = new Map<number, Named>();
  #all: (Refusal & { number: number })[] = [];

  /** `nameOf` finds the process, as long as it is there. */
  constructor(nameOf: (asking: Asking) => Named | undefined) {
    this.#nameOf = nameOf;
  }

  /** Somebody waits for memory. */
  begin(asking: Asking): void {
    const named = this.#nameOf(asking);
    if (named) this.#waiting.set(asking.memory, named);
  }

  /** There was none. `id` is what the engine calls the container. */
  add(asking: Asking, id: string): void {
    const { container: number, what, memory, asked } = asking;
    const named = this.#waiting.get(memory) ?? (memory ? this.#nameOf(asking) : undefined);
    this.#waiting.delete(memory);
    // One that tries again and again is there once.
    this.#all = this.#all.filter((other) => other.number !== number || other.what !== what || other.program !== named?.program);
    this.#all.push({ number, container: id, at: performance.timeOrigin + performance.now(), what, ...named, ...(asked && { asked }) });
  }

  /** The container starts again, or it is gone. */
  forget(container: number): void {
    this.#all = this.#all.filter(({ number }) => number !== container);
  }

  clear(): void {
    this.#all = [];
    this.#waiting.clear();
  }

  /** The oldest one comes first. */
  list(): Refusal[] {
    return this.#all.map(({ number: _, ...refusal }) => refusal);
  }
}
