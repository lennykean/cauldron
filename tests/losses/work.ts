// One kind of work that must not get lost.
import type { Cauldron } from './cauldron.ts';

export interface Finding {
  /**
   * - `lost`: it was confirmed, and is not there any more, or an older version is.
   * - `damaged`: something is there that nobody has written, or a program cannot read its data any more.
   * - `stuck`: the data is there, but one cannot go on without repairing something by hand.
   */
  kind: 'lost' | 'damaged' | 'stuck';
  text: string;
  /** How long before the end it was confirmed, in milliseconds. */
  age?: number;
  /** The program has asked for safety with `fsync`, or it knows that Docker keeps what it confirms. */
  wasSafe: boolean;
}

export interface Work {
  readonly name: string;
  /** Once, when nothing is stored yet. */
  prepare(cauldron: Cauldron): Promise<void>;
  /**
   * Works until Cauldron ends, and remembers what was confirmed. It calls `note` for each confirmation: if there were
   * none, a round proves nothing. Returns what a program said in the end.
   */
  work(cauldron: Cauldron, random: Random, note: () => void): Promise<string | void>;
  /**
   * After the next start: compares what is there with what was confirmed until `end`. What it finds counts as
   * right from then on, so that nothing is reported twice.
   */
  check(cauldron: Cauldron, end: number): Promise<Finding[]>;
}

/** A whole number from 0 to below `limit`. */
export type Random = (limit: number) => number;

/** Always the same numbers for a seed. */
export function randomFrom(seed: number): Random {
  let state = seed >>> 0;
  return (limit) => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), state | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return Math.floor((((mixed ^ (mixed >>> 14)) >>> 0) / 2 ** 32) * limit);
  };
}

/** The newest version of something that was confirmed, and when. */
export interface Confirmed {
  version: number;
  at: number;
}
