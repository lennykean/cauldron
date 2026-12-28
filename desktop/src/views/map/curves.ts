// How threads hang between two places.

import type { Place } from './layout.ts';

/** From, two points that bend it, and to. */
export type Curve = readonly [Place, Place, Place, Place];

/** What a thread is tied to: a container with its radius, or a port or a host, which are points. */
export interface Knot extends Place {
  radius: number;
}

/** Around containers that a thread only passes, and the room for their names below. */
const CLEAR = 13;
const NAME = { width: 50, height: 40 };
/** Several threads between the same two hang below each other. */
const APART = 6.5;

/** `sag` is how far down it is pulled. Threads leave a container on the side where the other end is. */
export function hang(a: Knot, b: Knot, sag: number): Curve {
  const dx = b.x - a.x;
  const above = Math.abs(dx) < Math.max(a.radius, b.radius, 1);
  const [sideA, sideB] = above ? [1, 1] : dx > 0 ? [1, -1] : [-1, 1];
  const from = { x: a.x + sideA * a.radius, y: a.y };
  const to = { x: b.x + sideB * b.radius, y: b.y };
  const reach = above ? 34 + Math.abs(b.y - a.y) * 0.2 : Math.max(20, Math.abs(to.x - from.x) * 0.38);
  return [from, { x: from.x + sideA * reach, y: from.y + sag }, { x: to.x + sideB * reach, y: to.y + sag }, to];
}

/** The sag of the first thread between the two, so that it does not run through other containers. */
export function sagAround(a: Knot, b: Knot, others: Iterable<Knot>): number {
  const own = 7 + Math.hypot(b.x - a.x, b.y - a.y) * 0.05;
  const near = [...others].filter((pot) => pot !== a && pot !== b && pot.x > Math.min(a.x, b.x) - 90 && pot.x < Math.max(a.x, b.x) + 90);
  if (!near.length) return own;
  const isFree = (sag: number) => {
    const curve = hang(a, b, sag);
    for (let i = 1; i < 24; i++) {
      const at = pointOn(curve, i / 24);
      if (near.some((pot) => touches(pot, at))) return false;
    }
    return true;
  };
  for (let more = 0; more <= 480; more += 16) {
    if (isFree(own + more)) return own + more;
    if (more && isFree(own - more)) return own - more;
  }
  return own;
}

/** For the thread with this number, counted from the first one. */
export const sagOf = (first: number, index: number): number => first + (first < 0 ? -1 : 1) * index * APART;

function touches({ x, y, radius }: Knot, at: Place): boolean {
  if (Math.hypot(at.x - x, at.y - y) < radius + CLEAR) return true;
  return Math.abs(at.x - x) < NAME.width && at.y > y && at.y < y + radius + NAME.height;
}

export function pointOn([a, b, c, d]: Curve, t: number): Place {
  const s = 1 - t;
  const [p, q, r, u] = [s * s * s, 3 * s * s * t, 3 * s * t * t, t * t * t];
  return { x: a.x * p + b.x * q + c.x * r + d.x * u, y: a.y * p + b.y * q + c.y * r + d.y * u };
}

/** How far a point is from the thread, for finding out what somebody points at. */
export function distanceTo(curve: Curve, { x, y }: Place): number {
  let nearest = Infinity;
  let before = curve[0];
  for (let i = 1; i <= 20; i++) {
    const next = pointOn(curve, i / 20);
    const [dx, dy] = [next.x - before.x, next.y - before.y];
    const t = Math.min(1, Math.max(0, ((x - before.x) * dx + (y - before.y) * dy) / Math.max(1e-6, dx * dx + dy * dy)));
    nearest = Math.min(nearest, Math.hypot(before.x + dx * t - x, before.y + dy * t - y));
    before = next;
  }
  return nearest;
}
