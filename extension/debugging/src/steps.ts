// Says in the log what took so long. Nobody can repeat a click that was slow yesterday.

/** Milliseconds that are not worth a word. */
const FINE = 2000;

export class Steps {
  readonly #start = performance.now();
  readonly #done: string[] = [];
  #last = this.#start;

  /** This has just been done. */
  done(step: string): void {
    const now = performance.now();
    this.#done.push(`${step} ${Math.round(now - this.#last)}`);
    this.#last = now;
  }

  /** `what` was slow, if it was. */
  tell(what: string): void {
    const all = Math.round(performance.now() - this.#start);
    if (all > FINE) console.warn(`${what} took ${all} ms: ${this.#done.join(', ')}`);
  }
}
