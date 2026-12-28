/** How long and how exactly to remember. The newest values are kept in small steps, and older ones in bigger ones. */
const LEVELS = [
  { step: 250, size: 260 }, // One minute
  { step: 2_000, size: 330 }, // Ten minutes
  { step: 15_000, size: 300 }, // One hour
  { step: 120_000, size: 730 }, // One day
];

/** A number over time. It needs the same little memory, however long it goes on. */
export class Series {
  readonly #levels = LEVELS.map(({ step, size }) => new Level(step, size));

  add(time: number, value: number): void {
    for (const level of this.#levels) level.add(time, value);
  }

  /** The mean and the highest value from `from` until before `to`. Undefined if there are none. */
  read(from: number, to: number): { mean: number; max: number } | undefined {
    // The finest steps that still reach back to the beginning.
    const level = this.#levels.find((level) => level.reachesBackTo(from)) ?? this.#levels.at(-1)!;
    return level.read(from, to);
  }
}

class Level {
  readonly step: number;
  readonly #size: number;
  /** Which step of all time is in a slot. The slots are used again and again, in a circle. */
  readonly #index: Float64Array;
  readonly #sum: Float64Array;
  readonly #max: Float64Array;
  readonly #count: Uint32Array;
  #newest = -1;

  constructor(step: number, size: number) {
    this.step = step;
    this.#size = size;
    this.#index = new Float64Array(size).fill(-1);
    this.#sum = new Float64Array(size);
    this.#max = new Float64Array(size);
    this.#count = new Uint32Array(size);
  }

  add(time: number, value: number): void {
    const index = Math.floor(time / this.step);
    const slot = index % this.#size;
    if (this.#index[slot] !== index) {
      this.#index[slot] = index;
      this.#sum[slot] = 0;
      this.#max[slot] = -Infinity;
      this.#count[slot] = 0;
    }
    this.#sum[slot]! += value;
    this.#max[slot] = Math.max(this.#max[slot]!, value);
    this.#count[slot]!++;
    this.#newest = Math.max(this.#newest, index);
  }

  reachesBackTo(time: number): boolean {
    return Math.floor(time / this.step) > this.#newest - this.#size;
  }

  read(from: number, to: number): { mean: number; max: number } | undefined {
    let [sum, max, count] = [0, -Infinity, 0];
    const first = Math.max(Math.floor(from / this.step), this.#newest - this.#size + 1);
    const last = Math.max(first, Math.ceil(to / this.step) - 1);
    for (let index = first; index <= last && index <= this.#newest; index++) {
      const slot = index % this.#size;
      if (this.#index[slot] !== index) continue;
      sum += this.#sum[slot]!;
      count += this.#count[slot]!;
      max = Math.max(max, this.#max[slot]!);
    }
    return count === 0 ? undefined : { mean: sum / count, max };
  }
}
