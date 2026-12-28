// Saves the machine and goes back to there, again and again, while a program runs. The program
// must not notice, and print what it always does.
import type { Machine, Output } from '../../machine/src/machine.ts';
import type { Collector } from './machine-job.ts';

/** How often to do something, how long to wait in between, in milliseconds, and how many moments to keep. */
const MOVES = 16;
const LONGEST_WAIT = 40;
const MOMENTS = 3;

/** Always the same numbers for the same seed, from 0 to 1. */
export function randomFrom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), state | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 2 ** 32;
  };
}

export class Rewinder {
  readonly #machine: Pick<Machine, 'save' | 'restore' | 'forget'>;
  readonly #collected: Collector;
  readonly #random: () => number;
  readonly #moments: { id: number; output: Output[] }[] = [];
  readonly #steps: string[] = [];
  #left = MOVES;
  #isOver = false;
  #hasGoneBack = false;
  #moving: Promise<void>;

  constructor(machine: Pick<Machine, 'save' | 'restore' | 'forget'>, collected: Collector, seed: number) {
    this.#machine = machine;
    this.#collected = collected;
    this.#random = randomFrom(seed);
    this.#moving = this.#move();
    this.#moving.catch(() => {}); // `wentBack` reports it.
  }

  /** What happened, such as `+1 <1 +2`: saved, went back to there, and saved again. */
  get story(): string {
    return this.#steps.join(' ');
  }

  /** The program has ended. If the machine went back to a moment before that, it still runs. */
  async wentBack(): Promise<boolean> {
    this.#isOver = true;
    await this.#moving;
    this.#isOver = false;
    const result = this.#hasGoneBack;
    this.#hasGoneBack = false;
    if (result) this.#moving = this.#move();
    else for (const { id } of this.#moments) await this.#machine.forget(id);
    return result;
  }

  async #move(): Promise<void> {
    for (; this.#left > 0; this.#left--) {
      await new Promise((resolve) => setTimeout(resolve, this.#random() * LONGEST_WAIT));
      if (this.#isOver) return;
      if (this.#moments.length && this.#random() < 0.5) {
        const { id, output } = this.#moments[Math.floor(this.#random() * this.#moments.length)];
        this.#steps.push(`<${id}`);
        await this.#machine.restore(id);
        this.#collected.restore(output);
        this.#hasGoneBack = true;
      } else {
        const { id } = await this.#machine.save();
        this.#steps.push(`+${id}`);
        this.#moments.push({ id, output: this.#collected.save() });
        if (this.#moments.length > MOMENTS) await this.#machine.forget(this.#moments.shift()!.id);
      }
    }
  }
}
