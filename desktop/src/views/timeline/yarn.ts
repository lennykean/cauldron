// How the thread is spun: two fibers around each other, which cross at every knot.

import { CURVE, TOP, type Knot, type Layout, type Strand } from './layout.ts';

export interface Measures {
  /** Of the whole canvas. */
  width: number;
  /** Where the words begin. */
  text: number;
  /** The middle of the thread. */
  x: number;
  /** From one lane to the next. */
  lane: number;
  /** The longest flame. */
  fire: number;
}

export interface Yarn {
  strand: Strand;
  /** The knots that there is room for, from the top. */
  knots: Knot[];
  /** The middle of the strand. */
  xAt(y: number): number;
  /** How often the fibers have crossed since the beginning of the strand. */
  turnsAt(y: number): number;
}

/** Hundreds of moments can be in one place. This many pixels are between two that can be seen. */
const APART = 6;
const APART_FROM_NAME = 9;
/** Between two crossings. */
const PITCH = 7;

export function spin(layout: Layout, { x, lane }: Measures): Yarn[] {
  const byStrand = Map.groupBy(layout.knots, ({ strand }) => strand);
  return layout.strands.map((strand) => {
    const { from, top, bottom } = strand;
    const own = x + strand.lane * lane;
    // Whatever goes on further down is wound up on the same ball.
    const isWoundUp = layout.older !== undefined && bottom >= layout.bottom;
    const begin = from && !isWoundUp ? x + from.strand.lane * lane : isWoundUp ? x : own;
    const knots = visible(byStrand.get(strand) ?? [], strand.isTrunk ? layout.settled : undefined);
    return {
      strand,
      knots,
      xAt: (y) => own + (begin - own) * smooth((y - (bottom - CURVE)) / CURVE),
      turnsAt: turns([top, ...knots.map(({ y }) => y), bottom]),
    };
  });
}

export const smooth = (share: number): number => {
  const s = Math.min(1, Math.max(0, share));
  return s * s * (3 - 2 * s);
};

/**
 * Chooses from the oldest to the newest, so that a new moment changes nothing further down. Above
 * `settled`, the places of moments change all the time. There, the knots stay in fixed places and
 * stand for whatever moment is there now.
 */
function visible(knots: readonly Knot[], settled = -Infinity): Knot[] {
  const names = knots.filter(({ moment }) => moment.name !== null);
  const chosen: Knot[] = [];
  let last = Infinity;
  for (const knot of knots.toReversed()) {
    if (knot.y < settled) break;
    if (knot.moment.name === null && (last - knot.y < APART || names.some(({ y }) => Math.abs(y - knot.y) < APART_FROM_NAME))) continue;
    chosen.unshift(knot);
    last = knot.y;
  }
  const recent = knots.filter(({ y, moment }) => y < settled && moment.name === null);
  const places: Knot[] = [];
  for (let y = settled - APART; y > TOP + APART / 2; y -= APART) {
    const knot = recent.find((knot) => Math.abs(knot.y - y) <= APART / 2);
    if (knot && !names.some((name) => Math.abs(name.y - y) < APART_FROM_NAME)) places.unshift({ ...knot, y });
  }
  return [...places, ...names.filter(({ y }) => y < settled), ...chosen].sort((a, b) => a.y - b.y);
}

/** Whole turns between two knots, so that the fibers meet there. */
function turns(ys: readonly number[]): (y: number) => number {
  const counts = [0];
  for (let i = ys.length - 1; i > 0; i--) counts.unshift(counts[0]! + (ys[i]! > ys[i - 1]! ? Math.max(1, Math.round((ys[i]! - ys[i - 1]!) / PITCH)) : 0));
  return (y) => {
    let [low, high] = [1, ys.length - 1];
    while (low < high) {
      const middle = (low + high) >> 1;
      if (ys[middle]! >= y) high = middle;
      else low = middle + 1;
    }
    const [a, b] = [ys[low - 1]!, ys[low]!];
    const share = b > a ? Math.min(1, Math.max(0, (y - a) / (b - a))) : 0;
    return counts[low - 1]! + (counts[low]! - counts[low - 1]!) * share;
  };
}
