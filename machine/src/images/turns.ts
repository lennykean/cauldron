/** Lets things that have the same name happen one after the other. */
export class Turns {
  readonly #last = new Map<string, Promise<void>>();

  take<T>(name: string, action: () => Promise<T>): Promise<T> {
    const result = (this.#last.get(name) ?? Promise.resolve()).then(action);
    const forget = () => {
      if (this.#last.get(name) === over) this.#last.delete(name);
    };
    const over: Promise<void> = result.then(forget, forget);
    this.#last.set(name, over);
    return result;
  }
}

/** Lets only so many things happen at once. The others wait in a row. */
export class Limit {
  readonly #most: number;
  readonly #queue: (() => void)[] = [];
  #running = 0;

  constructor(most: number) {
    this.#most = most;
  }

  /** How many things happen right now. */
  get running(): number {
    return this.#running;
  }

  async run<T>(signal: AbortSignal, action: () => Promise<T>): Promise<T> {
    if (this.#running >= this.#most) await new Promise<void>((resolve) => this.#queue.push(resolve));
    else this.#running++;
    try {
      signal.throwIfAborted();
      return await action();
    } finally {
      const next = this.#queue.shift();
      if (next) next();
      else this.#running--;
    }
  }
}
