/** What time it is for the machine, which does not have the clock of this page. */
export class MachineClock {
  #offset = -Infinity;

  /** A line from this time has just arrived. */
  hear(time: number): void {
    // The one that took the shortest time to get here says best what time it is there.
    const offset = time - performance.now();
    this.#offset = Math.abs(offset - this.#offset) > 2000 ? offset : Math.max(offset, this.#offset);
  }

  /** 0 until the first line. */
  get now(): number {
    return this.#offset === -Infinity ? 0 : performance.now() + this.#offset;
  }
}
