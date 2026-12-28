// The threads between containers. Each open connection is one, as long as there are only a few
// between the same two. A thread is spun when its connection opens, shines while data runs through
// it, and comes loose when the connection ends.
//
// All times are on the clock of the machine.

import type { Machine, MachineConnection } from '@cauldron/api-client';
import { DELAY, linkOf, type Link, type Pulse } from './traffic.ts';

/** More connections share the threads that there are. */
export const MOST = 7;
/** How long it takes to spin a thread, and to lose it. */
const SPIN = 380;
const LOOSE = 650;
/** Many programs open a connection for each request. They take the same place again, so that nothing flickers. */
const WARM = 2500;
/** After this time, a third of the light is left. */
const AFTERGLOW = 800;
const PLUCK = 240;
/** So long somebody can read why a connection was refused, unless another attempt succeeds. */
const REFUSED_FOR = 12_000;
/** How long the last attempt can be seen moving, and how long a refusal needs to fade. */
const MOVES_FOR = 1000;
const FADES_FOR = 500;

/** The light of the data that has run through a thread. */
export interface Glow {
  light: number;
  /** Which part of the light belongs to replies. */
  reply: number;
  lit: number;
  /** Data that starts to run makes it swing. */
  swing: number;
}

export interface Thread extends Glow {
  /** Since when it is there. It grows from the client to the server. */
  spun: number;
  /** Infinity as long as a connection holds it. */
  released: number;
  connections: number;
  /** When the last of these connections has ended. Infinity while one is open. */
  until: number;
}

export interface Bundle {
  link: Link;
  /** Places can be empty. */
  threads: (Thread | undefined)[];
  /** How many connections are open. */
  open: number;
}

/** Data on its way. */
export interface Spark {
  pulse: Pulse;
  thread: Thread;
  bundle: Bundle;
  index: number;
  /** From 0 to 1. */
  size: number;
  begun: boolean;
}

/** Attempts to connect that failed, all from one container to the same port. */
export interface Refusal {
  /** Undefined if a program has looked for the port in its own container. */
  link: Link | undefined;
  /** What could not be reached: a container, or a host outside. */
  target: string;
  /** The last attempt. */
  connection: MachineConnection;
  count: number;
  since: number;
  last: number;
  /** When it can be forgotten. */
  until: number;
}

/** 100 bytes are a third, 10 kB more than half, and 10 MB everything. */
export const sizeOf = (bytes: number): number => Math.min(1, Math.max(0.2, Math.log10(bytes + 1) / 7));

export class Threads {
  readonly bundles = new Map<string, Bundle>();
  readonly refusals = new Map<string, Refusal>();
  sparks: Spark[] = [];
  /** Where each open connection is. */
  readonly #places = new Map<number, { bundle: Bundle; thread: Thread; index: number }>();
  #hasRead = false;

  /** Forgets everything, for a jump in time. */
  reset(): void {
    for (const each of [this.bundles, this.refusals, this.#places]) each.clear();
    this.sparks = [];
    this.#hasRead = false;
  }

  /** Takes in one line of the machine, with the data that has moved since the one before. */
  read({ connections, time }: Machine, pulses: Pulse[]): void {
    const open = new Set<number>();
    for (const connection of connections.toSorted((a, b) => a.opened - b.opened)) {
      const link = linkOf(connection);
      if (connection.error) this.#refuse(link, connection);
      if (connection.error || !link) continue;
      if (!this.#places.has(connection.id)) this.#tie(link, connection);
      // Programs often try until the other one has started.
      const refusal = this.refusals.get(portOf(link, connection));
      if (refusal && connection.opened > refusal.connection.opened) refusal.until = Math.min(refusal.until, connection.opened + DELAY + SPIN);
      if (connection.closed === null) open.add(connection.id);
    }
    for (const pulse of pulses) {
      const place = this.#places.get(pulse.connection);
      if (place) this.sparks.push({ pulse, ...place, size: sizeOf(pulse.bytes), begun: false });
    }
    for (const [id, { thread, bundle }] of this.#places) {
      if (open.has(id)) continue;
      this.#places.delete(id);
      bundle.open--;
      if (--thread.connections > 0) continue;
      // It stays until everything has run through it.
      const last = this.sparks.filter((spark) => spark.thread === thread).map(({ pulse }) => pulse.end);
      thread.released = Math.max(time + DELAY, ...last);
    }
    this.#hasRead = true;
  }

  #tie(link: Link, { id, opened, closed }: MachineConnection): void {
    let bundle = this.bundles.get(link.id);
    if (!bundle) this.bundles.set(link.id, (bundle = { link, threads: [], open: 0 }));
    const index = placeIn(bundle, opened);
    const spun = this.#hasRead ? opened + DELAY : -Infinity;
    const thread = (bundle.threads[index] ??= { spun, released: Infinity, connections: 0, until: 0, ...dark() });
    thread.until = Math.max(thread.connections++ ? thread.until : 0, closed ?? Infinity);
    thread.released = Infinity;
    bundle.open++;
    this.#places.set(id, { bundle, thread, index });
  }

  #refuse(link: Link | undefined, connection: MachineConnection): void {
    const target = link?.server ?? connection.server.container;
    if (!target) return;
    const key = portOf(link, connection);
    const before = this.refusals.get(key);
    const last = connection.opened + DELAY;
    if (before?.connection.id === connection.id) return;
    this.refusals.set(key, { link, target, connection, count: (before?.count ?? 0) + 1, since: before?.since ?? last, last, until: last + REFUSED_FOR });
  }

  /** Moves on to this time. False when nothing will change until the next line. */
  step(time: number): boolean {
    let moving = false;
    for (const spark of this.sparks) {
      if (spark.begun || spark.pulse.start > time) continue;
      spark.begun = true;
      shineOn(spark.thread, spark.size, spark.pulse.reply, spark.pulse.start);
    }
    this.sparks = this.sparks.filter(({ pulse }) => time < tailEnd(pulse));
    if (this.sparks.length) moving = true;
    for (const [id, bundle] of this.bundles) {
      for (const [i, thread] of bundle.threads.entries()) {
        if (!thread) continue;
        if (time > thread.released + WARM) delete bundle.threads[i];
        else if (time < thread.spun + SPIN || thread.released !== Infinity || lightOf(thread, time) > 0) moving = true;
      }
      if (!bundle.open && bundle.threads.every((thread) => !thread)) this.bundles.delete(id);
    }
    for (const [key, refusal] of this.refusals) {
      const left = refusalLeft(refusal, time);
      if (left <= 0) this.refusals.delete(key);
      else if (left < FADES_FOR || time < refusal.last + MOVES_FOR) moving = true;
    }
    return moving;
  }
}

/** The first one that is free at this time. One that somebody has just left comes first, and if all are taken, the one with the fewest. */
function placeIn({ threads }: Bundle, time: number): number {
  let [free, least] = [-1, 0];
  for (let i = 0; i < MOST; i++) {
    const thread = threads[i];
    if (thread && (thread.connections ? thread.until <= time : time < thread.released + WARM)) return i;
    if (!thread && free < 0) free = i;
    if (thread && thread.connections < (threads[least]?.connections ?? Infinity)) least = i;
  }
  return free < 0 ? least : free;
}

/** How much longer it is there. */
export const refusalLeft = ({ until }: Refusal, time: number): number => until - time;

/** Attempts to reach the same port belong together. */
const portOf = (link: Link | undefined, { server }: MachineConnection): string => `${link?.id ?? server.container}:${server.port}`;

/** How far it has grown, from 0 to 1. */
export function reachOf({ spun }: Thread, time: number): number {
  const share = Math.min(1, Math.max(0, (time - spun) / SPIN));
  return 1 - (1 - share) ** 3;
}

/** 1 while a connection holds it, and then less and less. */
export const holdOf = ({ released }: Thread, time: number): number => Math.min(1, Math.max(0, 1 - (time - released) / LOOSE));

export const dark = (): Glow => ({ light: 0, reply: 0, lit: 0, swing: 0 });

/** Data begins to run through it. */
export function shineOn(thread: Glow, size: number, isReply: boolean, time: number): void {
  const light = lightOf(thread, time);
  const share = size / Math.max(size, light);
  thread.reply = isReply ? share : thread.reply * (1 - share);
  thread.light = Math.max(light, size);
  thread.lit = time;
  thread.swing = size;
}

/** From 0 to 1. */
export function lightOf({ light, lit }: Glow, time: number): number {
  const left = light * Math.exp(-Math.max(0, time - lit) / AFTERGLOW);
  return left < 0.01 ? 0 : left;
}

/** From -1 to 1. A string swings around its place, less and less. */
export const swingOf = ({ swing, lit }: Glow, time: number): number => (time < lit ? 0 : swing * Math.exp(-(time - lit) / PLUCK) * Math.sin((time - lit) / 34));

/** What is behind the head of a spark, as a share of the thread. */
export const TAIL = 0.24;
const tailEnd = ({ start, end }: Pulse) => end + (end - start) * TAIL;

/** The place of a spark's head on the thread. After 1, only its tail is left. */
export const headOf = ({ start, end }: Pick<Pulse, 'start' | 'end'>, time: number): number => (time - start) / (end - start);
