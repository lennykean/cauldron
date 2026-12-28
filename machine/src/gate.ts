// Some things have to happen alone: nobody may create a container while the machine is
// copied, or put back.

/** Lets many act at the same time, or one alone. Whoever comes first goes first. */
export class Gate {
  /** How many act right now. */
  #inside = 0;
  #isAlone = false;
  readonly #waiting: { isAlone: boolean; enter: () => void }[] = [];

  /** Acts together with others. If nothing stands in the way, that is right now. */
  share<T>(act: () => T | Promise<T>): T | Promise<T> {
    if (this.#isAlone || this.#waiting.length) return this.#wait(false).then(() => this.#run(act));
    this.#inside++;
    return this.#run(act);
  }

  /** Waits until nobody else acts, and holds up all others. */
  async alone<T>(act: () => Promise<T>): Promise<T> {
    if (this.#inside || this.#waiting.length) await this.#wait(true);
    else this.#enter(true);
    return this.#run(act);
  }

  /** Continue an exclusive operation after its callback returns, until the caller releases it. */
  keepAlone(): () => void {
    if (!this.#isAlone) throw new Error('The gate is not held exclusively');
    this.#inside++;
    return () => this.#leave();
  }

  #enter(isAlone: boolean): void {
    this.#inside++;
    this.#isAlone = isAlone;
  }

  #wait(isAlone: boolean): Promise<void> {
    return new Promise((resolve) => {
      this.#waiting.push({
        isAlone,
        enter: () => {
          this.#enter(isAlone);
          resolve();
        },
      });
    });
  }

  #run<T>(act: () => T | Promise<T>): T | Promise<T> {
    let result: T | Promise<T>;
    try {
      result = act();
    } catch (error) {
      this.#leave();
      throw error;
    }
    if (result instanceof Promise) return result.finally(() => this.#leave());
    this.#leave();
    return result;
  }

  #leave(): void {
    this.#inside--;
    if (!this.#inside) this.#isAlone = false;
    while (this.#waiting.length && !this.#isAlone && !(this.#waiting[0]!.isAlone && this.#inside)) {
      this.#waiting.shift()!.enter();
    }
  }
}
