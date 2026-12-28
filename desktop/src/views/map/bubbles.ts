// The processes of one container, as bubbles that push each other aside.

import type { MachineProcess } from '@cauldron/api-client';
import { settledHeat } from '../../ui/heat.ts';

export interface Bubble {
  process: MachineProcess;
  /** Relative to the middle of the container. */
  x: number;
  y: number;
  radius: number;
  /** What the radius is on its way to. */
  size: number;
  heat: number;
  warmth: number;
}

/** A process that has ended. */
export interface Burst {
  x: number;
  y: number;
  radius: number;
  /** When its bubble comes up, unless it was there before. */
  born: number;
  ends: number;
}

const SMALLEST = 5;
const LARGEST = 34;
const GAP = 1.6;
/** Between the bubbles and the ring of the container. */
const RIM = 6;
const EMPTY_RADIUS = 21;
/** How long a bubble needs to come up and to burst, and how long it stays for a process that was over at once. */
const RISE = 130;
const FADE = 280;
const STAY = 340;
/** A script can start hundreds of programs in a second. Nobody can see more than these. */
const MOST_BURSTS = 24;

/** The area stands for the memory. 4 MiB have a radius of 7, 100 MiB of 16, and 500 MiB of 26. */
export const bubbleSize = (memory: number): number => Math.min(LARGEST, SMALLEST + (memory / 2 ** 20) ** 0.55 * 0.88);

/** How large a container has to be for these processes. In steps, so that it does not change all the time. */
export function containerRadius(processes: { memory: number }[], now: number): number {
  const sizes = processes.map(({ memory }) => bubbleSize(memory) + GAP);
  const area = sizes.reduce((sum, size) => sum + size * size, 0);
  const wanted = Math.max(EMPTY_RADIUS + RIM, Math.max(0, ...sizes) + RIM, Math.sqrt(area / 0.7) + RIM);
  return wanted > now || wanted < now - 9 ? Math.ceil(wanted / 4) * 4 : now;
}

/** How far a bubble has come up, and how far it has burst. Both go from 0 to 1. */
export const phasesOf = ({ born, ends }: Burst, time: number): { up: number; burst: number } => ({ up: easeOut((time - born) / RISE), burst: easeOut((time - ends) / FADE) });
const easeOut = (part: number): number => 1 - (1 - Math.min(1, Math.max(0, part))) ** 3;

export class Bubbles {
  readonly all = new Map<string, Bubble>();
  bursts: Burst[] = [];
  #flashes = 0;
  /** While this is above zero, things move. */
  #energy = 1;

  /** The keys are from `processKey`. Bubbles of processes that are not there any more burst at `time`. */
  show(processes: ReadonlyMap<string, { process: MachineProcess; cpu: number }>, time: number): void {
    for (const [key, { process, cpu }] of processes) {
      const bubble = this.all.get(key) ?? this.#add(key, process);
      const size = bubbleSize(process.memory);
      if (Math.abs(size - bubble.size) > 0.25) this.#wake(0.4);
      Object.assign(bubble, { process, size, warmth: settledHeat(bubble.warmth, cpu) });
    }
    for (const [key, { x, y, radius }] of this.all) {
      if (processes.has(key)) continue;
      this.all.delete(key);
      this.#burst({ x, y, radius, born: -Infinity, ends: time });
      this.#wake(1);
    }
  }

  /** Processes that were over before the machine could show them come up next to the one that has started them, and burst. */
  flash(processes: { parent: number; start: number }[]): void {
    for (const { parent, start } of processes.slice(-MOST_BURSTS)) {
      const from = this.#bubbleOf(parent);
      const angle = this.#flashes++ * 2.4;
      const distance = from ? from.radius + SMALLEST + GAP : SMALLEST * 2;
      this.#burst({ x: (from?.x ?? 0) + Math.cos(angle) * distance, y: (from?.y ?? 0) + Math.sin(angle) * distance, radius: SMALLEST, born: start, ends: start + STAY });
    }
  }

  #burst(burst: Burst): void {
    this.bursts.push(burst);
    if (this.bursts.length > MOST_BURSTS) this.bursts.shift();
  }

  readonly #bubbleOf = (pid: number): Bubble | undefined => [...this.all.values()].find(({ process }) => process.pid === pid);

  /** A new process splits off from the one that has started it. */
  #add(key: string, process: MachineProcess): Bubble {
    const parent = this.#bubbleOf(process.parent);
    const angle = process.pid * 2.4;
    const distance = parent ? parent.radius * 0.7 : 6;
    const bubble = { process, x: (parent?.x ?? 0) + Math.cos(angle) * distance, y: (parent?.y ?? 0) + Math.sin(angle) * distance, radius: 0, size: 0, heat: 0, warmth: 0 };
    this.all.set(key, bubble);
    this.#wake(1);
    return bubble;
  }

  #wake(energy: number): void {
    this.#energy = Math.max(this.#energy, energy);
  }

  /** Moves everything on by some milliseconds. False when nothing has to move any more. */
  step(time: number, passed: number, radius: number): boolean {
    const bubbles = [...this.all.values()];
    const [grow, warm] = [1 - Math.exp(-passed / 110), 1 - Math.exp(-passed / 260)];
    let changing = false;
    for (const bubble of bubbles) {
      if (Math.abs(bubble.size - bubble.radius) > 0.05 || Math.abs(bubble.warmth - bubble.heat) > 0.004) changing = true;
      bubble.radius += (bubble.size - bubble.radius) * grow;
      bubble.heat += (bubble.warmth - bubble.heat) * warm;
    }
    if (this.#energy > 0.01) this.#settle(bubbles, passed, radius);
    this.bursts = this.bursts.filter(({ ends }) => time < ends + FADE);
    for (const burst of this.bursts) keepInside(burst, radius - RIM + 2);
    return changing || this.#energy > 0.01 || this.bursts.length > 0;
  }

  #settle(bubbles: Bubble[], passed: number, radius: number): void {
    const pull = (1 - Math.exp(-passed / 240)) * Math.min(1, this.#energy * 1.5);
    this.#energy *= Math.exp(-passed / 380);
    for (const bubble of bubbles) {
      bubble.x -= bubble.x * pull;
      bubble.y -= bubble.y * pull;
    }
    for (let round = 0; round < 6; round++) {
      for (let i = 0; i < bubbles.length; i++) for (let j = i + 1; j < bubbles.length; j++) pushApart(bubbles[i]!, bubbles[j]!);
      for (const bubble of bubbles) keepInside(bubble, radius - RIM + 2);
    }
  }
}

/** The lighter one gives way more. */
function pushApart(a: Bubble, b: Bubble): void {
  let [dx, dy] = [b.x - a.x, b.y - a.y];
  let distance = Math.hypot(dx, dy);
  const overlap = a.radius + b.radius + GAP - distance;
  if (overlap <= 0) return;
  if (distance < 0.01) [dx, dy, distance] = [1, 0.3, 1.04];
  const share = (b.radius * b.radius + 1) / (a.radius * a.radius + b.radius * b.radius + 2);
  const [x, y] = [(dx / distance) * overlap, (dy / distance) * overlap];
  a.x -= x * share;
  a.y -= y * share;
  b.x += x * (1 - share);
  b.y += y * (1 - share);
}

function keepInside(bubble: { x: number; y: number; radius: number }, radius: number): void {
  const distance = Math.hypot(bubble.x, bubble.y);
  const most = Math.max(0, radius - bubble.radius);
  if (distance <= most) return;
  bubble.x *= most / distance;
  bubble.y *= most / distance;
}
