// Where everything is in the picture of cauldron-bridge: containers to the left, and what they can
// reach through it to the right.

import type { Place } from '../map/layout.ts';

/** Where connections through the bridge can lead. A private network is only there after it was used. */
export type Side = 'internet' | 'pc' | 'network';

export interface Plan {
  /** In the order of the containers. There can be more of those than pots. */
  pots: Place[];
  /** Where the first container will be. */
  empty: Place;
  /** Of a pot. */
  radius: number;
  /** Whether there is room for the names of containers. */
  hasNames: boolean;
  /** Where the threads of all containers meet, and where the bridge is. */
  near: Place;
  far: Place;
  sides: ReadonlyMap<Side, Place>;
}

export const HEIGHT = 132;
const MIDDLE = 62;
/** For the names of the sides. */
const WORDS = 86;
/** From a pot to its name. */
export const NEXT_TO = 9;
/** So wide it has names. */
const WIDE = 480;
/** Pots stand on arcs around the knot, so that no thread is much longer than the others. */
const IN_ARC = 5;
const ARCS = 3;
const APART = 22;

/** `names` is how wide the longest name of a container is. */
export function planOf(count: number, width: number, others: readonly Side[], names: number): Plan {
  const isWide = width >= WIDE;
  const hasNames = isWide && count <= IN_ARC;
  const shown = Math.min(count, IN_ARC * ARCS);
  const arcs = Math.max(1, Math.ceil(shown / IN_ARC));
  const radius = arcs === 1 ? 10 : 8;
  const reach = (arc: number) => (isWide ? 58 : 46) + arc * 27;
  const near = { x: (hasNames ? names + NEXT_TO : 0) + radius + 5 + reach(arcs - 1), y: MIDDLE };
  const far = { x: width - WORDS - (isWide ? 66 : 40), y: MIDDLE };
  const pots: Place[] = [];
  for (let arc = 0; arc < arcs; arc++) {
    // Equal parts, and the last arc has what is left.
    const inArc = Math.floor((shown + arc) / arcs);
    const between = hasNames ? 24 : APART;
    // Threads of the arc behind run between two pots.
    const shift = arc % 2 === 1 && inArc % 2 === Math.floor(shown / arcs) % 2 ? between / 2 : 0;
    for (let i = 0; i < inArc; i++) {
      const y = (i - (inArc - 1) / 2) * between + shift;
      pots.push({ x: near.x - Math.sqrt(reach(arc) ** 2 - y ** 2), y: MIDDLE + y });
    }
  }
  const step = others.length > 2 ? 34 : 56;
  const sides = new Map(others.map((side, i) => [side, { x: width - WORDS, y: MIDDLE + (i - (others.length - 1) / 2) * step }]));
  return { pots, empty: { x: near.x - reach(0), y: MIDDLE }, radius, hasNames, near, far, sides };
}

/** The PC itself, as containers see it. */
const PC = '192.168.65.254';

/** What this address belongs to, as far as one can tell without looking up names. */
export function sideOf(address: string): Side {
  if (address === PC) return 'pc';
  return /^(10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|f[cd]|fe[89ab])/i.test(address) ? 'network' : 'internet';
}
