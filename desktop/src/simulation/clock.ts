// Time and chance. Everything in the stand-in gets both from here, so that a
// test can control them.

export interface Clock {
  /** Milliseconds since 1970, with fractions. It never goes back. */
  now(): number;
  /** Calls `action` after this many milliseconds. Returns a function that prevents it. */
  after(delay: number, action: () => void): () => void;
  /** The same for those who look at the machine. A clock that makes programs faster leaves this alone. */
  tick(delay: number, action: () => void): () => void;
}

// setTimeout accepts at most a signed 32-bit delay in milliseconds.
const MAX_DELAY = 2_147_483_647;

export class RealClock implements Clock {
  readonly #speed: number;
  #offset = Date.now() - performance.now();

  /** With a `speed` of 10, all waiting is ten times as short. The time of day stays right. */
  constructor(speed = 1) {
    this.#speed = speed;
  }

  now(): number {
    const now = performance.now() + this.#offset;
    // `performance.now` can stand still while the PC sleeps.
    const behind = Date.now() - now;
    if (behind < 1000) return now;
    this.#offset += behind;
    return now + behind;
  }

  after(delay: number, action: () => void): () => void {
    return this.tick(delay / this.#speed, action);
  }

  tick(delay: number, action: () => void): () => void {
    if (delay > MAX_DELAY) {
      const deadline = this.now() + delay;
      const check = () => {
        const left = deadline - this.now();
        if (left <= 0) action();
        else timer = setTimeout(check, Math.min(MAX_DELAY, Math.ceil(left)));
      };
      let timer = setTimeout(check, MAX_DELAY);
      return () => clearTimeout(timer);
    }
    const timer = setTimeout(action, delay);
    return () => clearTimeout(timer);
  }
}

/** Time that only passes when a test says so. */
export class TestClock implements Clock {
  #now: number;
  #waiting: { time: number; action: () => void }[] = [];

  constructor(start = Date.UTC(2026, 0, 5, 9)) {
    this.#now = start;
  }

  now(): number {
    return this.#now;
  }

  after(delay: number, action: () => void): () => void {
    const entry = { time: this.#now + Math.max(0, delay), action };
    this.#waiting.push(entry);
    return () => void (this.#waiting = this.#waiting.filter((other) => other !== entry));
  }

  tick(delay: number, action: () => void): () => void {
    return this.after(delay, action);
  }

  /** Runs everything that is due in this time, in the right order. */
  async pass(time: number): Promise<void> {
    const end = this.#now + time;
    await settle();
    for (;;) {
      const next = this.#waiting.reduce<{ time: number; action: () => void } | null>((first, entry) => (!first || entry.time < first.time ? entry : first), null);
      if (!next || next.time > end) break;
      this.#waiting = this.#waiting.filter((entry) => entry !== next);
      this.#now = Math.max(this.#now, next.time);
      next.action();
      await settle();
    }
    this.#now = end;
  }
}

/** Lets everything run that does not wait for time. */
const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

/** The same seed always gives the same numbers. */
export class Random {
  #state: number;

  constructor(seed = 1) {
    this.#state = seed;
  }

  /** From 0 up to 1. */
  next(): number {
    // https://github.com/bryc/code/blob/master/jshash/PRNGs.md#mulberry32
    this.#state = (this.#state + 0x6d2b79f5) | 0;
    let t = Math.imul(this.#state ^ (this.#state >>> 15), 1 | this.#state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }

  between(low: number, high: number): number {
    return low + (high - low) * this.next();
  }

  integer(low: number, high: number): number {
    return Math.floor(this.between(low, high + 1));
  }

  hex(length: number): string {
    return Array.from({ length }, () => this.integer(0, 15).toString(16)).join('');
  }
}
