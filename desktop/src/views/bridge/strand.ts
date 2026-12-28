// The picture of cauldron-bridge. The first thread of a spider's web is the bridge thread: the wind
// carries its loose end until it catches on the other side. Here it leads from the containers to
// this PC. All light on it is data that the bridge really carries.

import type { MachineConnection } from '@cauldron/api-client';
import type { Stage } from '../../model/bridge.ts';
import type { Picture } from '../../model/machine.ts';
import { mix } from '../../ui/colors.ts';
import { settledHeat } from '../../ui/heat.ts';
import { hang, pointOn, type Curve } from '../map/curves.ts';
import type { Place } from '../map/layout.ts';
import type { Palette } from '../map/palette.ts';
import type { Frame } from '../map/renderer.ts';
import { dark, headOf, lightOf, shineOn, sizeOf, TAIL, type Glow } from '../map/threads.ts';
import { Traffic, type Pulse } from '../map/traffic.ts';
import { sideOf, type Plan, type Side } from './plan.ts';

/** Slower than in the live view, because the way is longer. */
const TRAVELS_FOR = 1000;
/** How long the bridge and the page need to greet each other. */
const GREETS_FOR = 620;
/** How much of a thread can be seen while nothing runs through it. */
const IDLE = 0.4;
/** The bridge thread is what the picture is about. */
const MAIN = 0.75;
const GROWS_FOR = 380;
const FADES_FOR = 240;
/** So near, the loose end has caught, or something is at rest. In pixels. */
const CAUGHT = 5;
const AT_REST = 0.06;

/** A point of the bridge thread. It is pulled to its place, and swings a little beyond it. */
interface Mass extends Place {
  vx: number;
  vy: number;
}

/** How strongly it is pulled, and how fast that calms down. */
interface Pull {
  end: readonly [strength: number, calm: number];
  bends: readonly [strength: number, calm: number];
}

const PULLS: Record<Stage, Pull> = {
  off: { end: [26, 6.5], bends: [30, 6] },
  waiting: { end: [16, 6], bends: [20, 6] },
  stuck: { end: [60, 11], bends: [60, 8] },
  on: { end: [150, 19], bends: [170, 6.5] },
};

interface Pot extends Place {
  shown: number;
  isGone: boolean;
  goal: Place;
  heat: number;
  warmth: number;
  glow: Glow;
}

/** Data on its way. `outward` is from the container to the other side. */
interface Spark {
  pot: string | undefined;
  /** Undefined ends at the bridge. */
  side: Side | undefined;
  outward: boolean;
  reply: boolean;
  size: number;
  start: number;
  end: number;
  /** How many threads it has already lit. */
  lit: number;
}

/** One thread that a spark runs through. */
interface Leg {
  curve: Curve;
  glow: Glow;
}

export class Strand {
  /** For people who do not want to see things move. Threads still shine. */
  still = false;
  readonly #traffic = new Traffic(TRAVELS_FOR);
  readonly #pots = new Map<string, Pot>();
  readonly #main = dark();
  readonly #sides = new Map<Side, { glow: Glow; shown: number }>();
  #plan: Plan | undefined;
  #stage: Stage | undefined;
  /** Two points that bend it, and its end. */
  #masses: [Mass, Mass, Mass] | undefined;
  /** How much of the threads behind the bridge there is, from 0 to 1. */
  #held = 0;
  /** Whether it has just caught. */
  #isNew = false;
  #sparks: Spark[] = [];
  #blows = 0;
  #last = -Infinity;

  /** `ids` are the containers in the plan. */
  show(stage: Stage, plan: Plan, ids: readonly string[]): void {
    const isFirst = this.#stage === undefined;
    if (stage === 'on' && !isFirst && this.#stage !== 'on') this.#isNew = true;
    if (stage !== 'on') this.#sparks = [];
    const isLarger = this.#plan && this.#plan.far.x !== plan.far.x;
    this.#stage = stage;
    this.#plan = plan;
    for (const [i, id] of ids.entries()) {
      const goal = plan.pots[i];
      if (!goal) break;
      const pot = this.#pots.get(id);
      if (pot) Object.assign(pot, { goal, isGone: false }, isLarger && goal);
      else this.#pots.set(id, { ...goal, goal, shown: isFirst ? 1 : 0, isGone: false, heat: 0, warmth: 0, glow: dark() });
    }
    const shown = new Set(ids.slice(0, plan.pots.length));
    for (const [id, pot] of this.#pots) if (!shown.has(id)) pot.isGone = true;
    for (const side of plan.sides.keys()) if (!this.#sides.has(side)) this.#sides.set(side, { glow: dark(), shown: isFirst ? 1 : 0 });
    if (isFirst || isLarger) this.#rest();
  }

  /** Everything is at its place at once. */
  #rest(): void {
    this.#masses = this.#goals().map((goal) => ({ ...goal, vx: 0, vy: 0 })) as [Mass, Mass, Mass];
    this.#held = this.#stage === 'on' ? 1 : 0;
  }

  /** Takes in what the machine has said. */
  feed({ machine, containers }: Picture): void {
    // It has gone back to an earlier moment.
    if (machine.time < this.#last) this.#traffic.reset();
    this.#last = machine.time;
    for (const [id, pot] of this.#pots) pot.warmth = settledHeat(pot.warmth, containers.get(id)?.cpu ?? 0);
    const carried = new Map(machine.connections.filter(({ through }) => through === 'cauldron-bridge').map((connection) => [connection.id, connection]));
    for (const pulse of this.#traffic.read({ ...machine, connections: [...carried.values()] })) {
      if (this.#stage === 'on') this.#sparks.push(sparkOf(pulse, carried.get(pulse.connection)!));
    }
  }

  /** Moves on to this time. False when nothing will change until there is something new. */
  step(time: number, passed: number): boolean {
    if (!this.#plan) return false;
    let isMoving = this.#movePots(passed);
    if (this.#moveThread(passed)) isMoving = true;
    if (this.#isNew && this.#held > 0.2) {
      this.#isNew = false;
      if (!this.still) this.#greet(time);
    }
    for (const spark of this.#sparks) this.#light(spark, time);
    this.#sparks = this.#sparks.filter((spark) => headOf(spark, time) < 1 + TAIL);
    const glows = [this.#main, ...[...this.#sides.values(), ...this.#pots.values()].map(({ glow }) => glow)];
    return isMoving || this.#sparks.length > 0 || glows.some((glow) => lightOf(glow, time) > 0);
  }

  /** The page has sent its token, and the bridge has taken it. */
  #greet(time: number): void {
    const common = { pot: undefined, side: undefined, size: 0.35, lit: 0 };
    const back = time + GREETS_FOR;
    this.#sparks.push({ ...common, outward: true, reply: false, start: time, end: back }, { ...common, outward: false, reply: true, start: back, end: back + GREETS_FOR });
  }

  #light(spark: Spark, time: number): void {
    const head = headOf(spark, time);
    if (head < 0) return;
    for (const { leg, from } of this.#wayOf(spark).slice(spark.lit)) {
      if (head < from) break;
      spark.lit++;
      shineOn(leg.glow, spark.size, spark.reply, time);
      // It hangs in the air, so it feels everything that arrives.
      if (leg.glow === this.#main && !this.still) for (const mass of this.#masses!.slice(0, 2)) mass.vy += 26 * spark.size;
    }
  }

  #movePots(passed: number): boolean {
    let isMoving = false;
    const near = 1 - Math.exp(-passed / 130);
    const approach = (now: number, goal: number, close: number) => {
      if (now === goal) return goal;
      isMoving = true;
      const next = now + (goal - now) * near;
      return this.still || Math.abs(goal - next) < close ? goal : next;
    };
    for (const [id, pot] of this.#pots) {
      pot.x = approach(pot.x, pot.goal.x, 0.1);
      pot.y = approach(pot.y, pot.goal.y, 0.1);
      pot.heat = approach(pot.heat, pot.warmth, 0.01);
      pot.shown = approach(pot.shown, pot.isGone ? 0 : 1, 0.01);
      if (pot.isGone && pot.shown === 0) this.#pots.delete(id);
    }
    for (const side of this.#sides.values()) side.shown = approach(side.shown, 1, 0.01);
    return isMoving;
  }

  #moveThread(passed: number): boolean {
    const [stage, plan, masses] = [this.#stage!, this.#plan!, this.#masses!];
    if (this.still) {
      this.#rest();
      return false;
    }
    this.#blows += passed / 1000;
    const goals = this.#goals();
    const { end, bends } = PULLS[stage];
    let isMoving = stage === 'waiting';
    for (const [i, mass] of masses.entries()) {
      if (pull(mass, goals[i]!, i === 2 ? end : bends, passed / 1000)) isMoving = true;
    }
    const isThere = stage === 'on' && Math.hypot(masses[2].x - plan.far.x, masses[2].y - plan.far.y) < CAUGHT;
    const before = this.#held;
    if (isThere) this.#held = Math.min(1, before + passed / GROWS_FOR);
    else if (stage !== 'on') this.#held = Math.max(0, before - passed / FADES_FOR);
    return isMoving || this.#held !== before;
  }

  /** Where the two points that bend the thread and its end want to be. */
  #goals(): [Place, Place, Place] {
    const { near, far } = this.#plan!;
    const length = far.x - near.x;
    const at = (x: number, y: number): Place => ({ x: near.x + x, y: near.y + y });
    switch (this.#stage!) {
      case 'on': {
        const sag = 10 + length * 0.035;
        return [at(length * 0.36, sag), at(length * 0.64, sag), far];
      }
      case 'off': {
        const reach = Math.min(length * 0.34, 118);
        return [at(reach * 0.72, 0), at(reach, 14), at(reach * 1.04, 47)];
      }
      case 'stuck':
        return [at(length * 0.34, 24), at(length * 0.66, 2), at(length - 26, 17)];
      case 'waiting': {
        // The wind. Its end is the lightest part, and the rest follows a little later.
        const sway = (period: number, late = 0) => Math.sin(((this.#blows - late) / period) * 2 * Math.PI);
        const reach = length * (0.7 + 0.09 * sway(5.3) + 0.045 * sway(2.3, 0.4));
        const lift = (late: number) => 15 * sway(3.7, late) + 6 * sway(1.7, late);
        return [at(reach * 0.34, 20 + lift(0.8) * 0.5), at(reach * 0.7, 2 + lift(0.4) * 0.9), at(reach, lift(0) - 6)];
      }
    }
  }

  /** The threads that a spark runs through, one after the other, and which part of the way each of them is. */
  #wayOf({ pot, side, outward }: Pick<Spark, 'pot' | 'side' | 'outward'>): { leg: Leg; from: number; to: number }[] {
    const legs: Leg[] = [{ curve: this.#mainCurve(), glow: this.#main }];
    const own = pot && this.#pots.get(pot);
    if (own) legs.unshift({ curve: this.#curveOf(own), glow: own.glow });
    const other = side && this.#plan!.sides.has(side) && this.#sides.get(side);
    if (other) legs.push({ curve: this.#sideCurve(side), glow: other.glow });
    if (!outward) legs.reverse();
    const lengths = legs.map(({ curve: [from, , , to] }) => Math.hypot(to.x - from.x, to.y - from.y));
    const all = lengths.reduce((sum, length) => sum + length, 0);
    let from = 0;
    return legs.map((leg, i) => ({ leg, from, to: (from += lengths[i]! / all) }));
  }

  #curveOf(pot: Pot): Curve {
    return hang({ ...pot, radius: this.#plan!.radius }, { ...this.#plan!.near, radius: 0 }, 5);
  }

  #mainCurve(): Curve {
    const [a, b, end] = this.#masses!;
    return [this.#plan!.near, a, b, end];
  }

  #sideCurve(side: Side): Curve {
    const { far, sides } = this.#plan!;
    return hang({ ...far, radius: 0 }, { ...sides.get(side)!, radius: 3.4 }, 5);
  }

  paint(frame: Frame, palette: Palette, time: number): void {
    frame.clear();
    if (!this.#plan) return;
    const { near, far, sides, radius, empty } = this.#plan;
    const { silk, bad, rim } = palette;
    const [stage, held] = [this.#stage!, this.#held];
    const thread = (curve: Curve, reach: number, glow: Glow, idle: number, width: number, shown: number) => {
      const light = lightOf(glow, time);
      const color = mix(silk, mix(palette.request, palette.reply, glow.reply), Math.min(1, light * 1.3));
      frame.ribbon(curve, 0, reach, width + light * 0.7, color, (idle + (1 - idle) * Math.min(1, light * 1.1)) * shown);
    };
    for (const pot of this.#pots.values()) thread(this.#curveOf(pot), 1, pot.glow, IDLE, 1, pot.shown);
    if (this.#pots.size === 0) {
      frame.ribbon(hang({ ...empty, radius }, { ...near, radius: 0 }, 5), 0, 1, 1, silk, IDLE / 2);
      frame.ring(empty, radius, 1.2, rim, 0.6, 14);
    }

    const main = this.#mainCurve();
    if (stage === 'stuck') frame.ribbon(main, 0, 1, 1.5, bad, 0.85);
    else thread(main, 1, this.#main, stage === 'off' ? 0.5 : MAIN, 1.3, 1);
    for (const [side, { glow, shown }] of this.#sides) {
      const place = sides.get(side);
      if (!place) continue;
      if (held > 0) thread(this.#sideCurve(side), 1 - (1 - held) ** 3, glow, IDLE, 1, shown);
      frame.disc(place, 3.4, palette.pot, shown);
      frame.ring(place, 3.4, 1.2, silk, (0.3 + 0.6 * held) * shown);
    }

    frame.disc(near, 2.4, silk, 0.9);
    if (held > 0) frame.disc(far, 2.4, silk, 0.9 * held);
    // The end that looks for something to hold on to.
    else if (stage === 'stuck') frame.ring(main[3], 3, 1.4, bad);
    else frame.ring(main[3], 2.6, 1.2, silk, stage === 'off' ? 0.6 : 0.95);

    if (!this.still) for (const spark of this.#sparks) this.#paintSpark(frame, palette, spark, time);
    for (const pot of this.#pots.values()) paintPot(frame, palette, pot, radius);
  }

  #paintSpark(frame: Frame, palette: Palette, spark: Spark, time: number): void {
    const head = headOf(spark, time);
    if (head <= 0) return;
    const [first, last] = [Math.max(0, head - TAIL), Math.min(1, head)];
    const color = spark.reply ? palette.reply : palette.request;
    const strength = (at: number) => (at - first) / (last - first);
    for (const { leg, from, to } of this.#wayOf(spark)) {
      const [begin, end] = [Math.max(first, from), Math.min(last, to)];
      if (begin >= end) continue;
      const place = (at: number) => (spark.outward ? (at - from) / (to - from) : 1 - (at - from) / (to - from));
      frame.spark(leg.curve, place(begin), place(end), 1.6 + spark.size * 2.2, color, strength(begin), strength(end));
      if (!palette.glows || end !== head) continue;
      // It comes up at one end and goes down at the other.
      frame.glow(pointOn(leg.curve, place(head)), 0, 9 + spark.size * 11, color, 0.5 * Math.min(1, head * 8, (1 - head) * 8));
    }
  }
}

/** The way of one pulse, from the connection that it belongs to. */
function sparkOf({ reply, bytes, start, end }: Pulse, { client, server, published }: MachineConnection): Spark {
  const isVisit = client.container === null;
  return { pot: client.container ?? server.container ?? undefined, side: published === null ? sideOf(server.address) : 'pc', outward: isVisit === reply, reply, size: sizeOf(bytes), start, end, lit: 0 };
}

/** One step of a spring, in seconds. True while it moves. */
function pull(mass: Mass, goal: Place, [strength, calm]: readonly [number, number], passed: number): boolean {
  const steps = Math.ceil(passed / 0.008);
  for (let i = 0; i < steps; i++) {
    const time = passed / steps;
    mass.vx += ((goal.x - mass.x) * strength - mass.vx * calm) * time;
    mass.vy += ((goal.y - mass.y) * strength - mass.vy * calm) * time;
    mass.x += mass.vx * time;
    mass.y += mass.vy * time;
  }
  const isAtRest = Math.hypot(goal.x - mass.x, goal.y - mass.y) < AT_REST && Math.hypot(mass.vx, mass.vy) < 1;
  if (isAtRest) Object.assign(mass, goal, { vx: 0, vy: 0 });
  return !isAtRest;
}

function paintPot(frame: Frame, palette: Palette, { x, y, shown, heat }: Pot, size: number): void {
  const radius = size * shown;
  for (const side of [-1, 1]) frame.ring({ x: x + side * (radius + 1), y }, 2.8, 1.1, palette.rim, 0.75 * shown);
  frame.disc({ x, y }, radius, palette.pot, shown);
  if (heat > 0.02) frame.ember({ x, y }, radius, palette.heat(0.35 + heat * 0.25), Math.min(0.85, heat * 1.2) * shown);
  frame.ring({ x, y }, radius, 1.4, palette.rim, shown);
}
