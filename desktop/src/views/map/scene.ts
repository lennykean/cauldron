// Everything that can be seen of the network, and how it moves. Containers are pots with their
// processes inside, networks are cloth, and connections are threads.

import type { Machine } from '@cauldron/api-client';
import { processKey, type Picture } from '../../model/machine.ts';
import { isRunning, isUnderWay } from '../../model/status.ts';
import { mix } from '../../ui/colors.ts';
import { settledHeat } from '../../ui/heat.ts';
import { Bubbles, containerRadius, phasesOf } from './bubbles.ts';
import { hang, pointOn, sagAround, sagOf, type Curve, type Knot } from './curves.ts';
import type { MapContainer, MapGraph, MapNetwork } from './graph.ts';
import { layOut, type Bounds, type Place } from './layout.ts';
import type { Palette } from './palette.ts';
import type { Frame } from './renderer.ts';
import { headOf, holdOf, lightOf, reachOf, refusalLeft, swingOf, TAIL, Threads, type Bundle, type Refusal } from './threads.ts';
import { DELAY, portNode, Traffic, type Link } from './traffic.ts';

/** What comes and goes, and moves to its place in between. */
interface Item extends Knot {
  target: Place;
  /** From 0 to 1, while it appears or goes. */
  shown: number;
  gone: boolean;
}

export interface Pot extends Item {
  container: MapContainer;
  bubbles: Bubbles;
  /** What the radius is on its way to. */
  size: number;
  /** The CPU time of all processes, as heat, and what it is on its way to. */
  heat: number;
  warmth: number;
  /** How much it pulls on the cloth, and what that is on its way to. */
  weight: number;
  load: number;
}

/** A published port, or a host outside. */
export interface Spot extends Item {
  id: string;
  kind: 'port' | 'host';
  /** The port on the PC, or the name of the host. */
  label: string;
  container: string;
}

export interface DrawnThread {
  bundle: Bundle;
  curve: Curve;
}

/** From the edge of a container to the hem of its network, and half the width of the cloth between two containers. */
const HEM = 50;
const WAIST = 38;
const KEEP_AWAY = 20;
/** The ears of a pot, where threads are tied to it. */
const EAR = 4.2;
/** How much of a thread can be seen while nothing runs through it. */
const IDLE = 0.34;
/** And of one that only waits for a connection. */
const WAITING = 0.16;
/** How long an attempt to connect is on its way until it fails. */
const ATTEMPT = 480;
/** From the end of its thread to what could not be reached. */
const GAP = 66;
/** Hosts outside that nobody has used for so long are gone. There can be many, so each container only has the last ones. */
const HOST_FOR = 60_000;
const MOST_HOSTS = 12;
const EMPTY: Bounds = { left: -200, top: -120, right: 200, bottom: 120 };

export class Scene {
  readonly pots = new Map<string, Pot>();
  readonly spots = new Map<string, Spot>();
  readonly threads = new Threads();
  bounds = EMPTY;
  /** The width of the window divided by its height. */
  aspect = 1.6;
  /** For people who do not want to see things move. Threads still shine, but nothing runs through them. */
  still = false;
  /** Another one when the cloth has changed. */
  clothVersion = 0;
  /** Another one when something has a new place in the layout. */
  layoutVersion = 0;
  drawn: DrawnThread[] = [];
  /** The last reason why something could not be reached, by the ID of the container or host. */
  refused: ReadonlyMap<string, Refusal> = new Map();
  /** The link that somebody points at. The others step back. */
  pointed: string | undefined;
  #networks: MapNetwork[] = [];
  readonly #angles = new Map<string, number>();
  readonly #traffic = new Traffic();
  /** Everything that has been connected, with the time of the last use. It decides about the layout, so nothing jumps when a connection ends. */
  readonly #links = new Map<string, { link: Link; used: number }>();
  readonly #sags = new Map<string, number>();
  #spans: { network: string; members: Pot[]; pairs: [Pot, Pot][]; others: Pot[] }[] = [];
  #isStale = true;
  #last = -Infinity;
  #woven = -1;

  show({ containers, networks }: MapGraph): void {
    const ids = new Set(containers.map(({ id }) => id));
    for (const container of containers) {
      const pot = this.pots.get(container.id);
      if (pot) Object.assign(pot, { container, gone: false });
      else this.pots.set(container.id, newPot(container));
    }
    for (const [id, pot] of this.pots) if (!ids.has(id)) pot.gone = true;
    this.#networks = networks;
    this.#isStale = true;
  }

  /** Takes in what the machine has said. */
  feed({ machine, processes, containers }: Picture): void {
    // The machine has gone back to an earlier moment. Its connections are other ones now.
    if (machine.time < this.#last) {
      this.#traffic.reset();
      this.threads.reset();
    }
    this.#last = machine.time;
    const inside = Map.groupBy(machine.processes, ({ container }) => container);
    const over = Map.groupBy(shortProcesses(machine), ({ container }) => container);
    for (const [id, pot] of this.pots) {
      const own = inside.get(id) ?? [];
      pot.bubbles.show(new Map(own.map((process) => [processKey(process), { process, cpu: processes.get(processKey(process)) ?? 0 }])), machine.time);
      pot.bubbles.flash(over.get(id) ?? []);
      const size = containerRadius(own, pot.size);
      if (size !== pot.size) this.#isStale = true;
      const { cpu = 0, memory = 0 } = containers.get(id) ?? {};
      Object.assign(pot, { size, warmth: settledHeat(pot.warmth, cpu), load: weightOf(memory) });
    }
    this.threads.read(machine, this.#traffic.read(machine));
    this.#rememberLinks(machine.time);
  }

  #rememberLinks(time: number): void {
    for (const { link } of [...this.threads.bundles.values(), ...this.threads.refusals.values()]) {
      if (!link) continue;
      if (!this.#links.has(link.id)) this.#isStale = true;
      this.#links.set(link.id, { link, used: time });
    }
    const hosts = Map.groupBy([...this.#links.values()].filter(({ link }) => isHost(link.server)), ({ link }) => link.client);
    for (const own of hosts.values()) {
      own.sort((a, b) => b.used - a.used);
      for (const [i, { link, used }] of own.entries()) {
        if (i < MOST_HOSTS && time - used < HOST_FOR) continue;
        this.#links.delete(link.id);
        this.#isStale = true;
      }
    }
  }

  /** Moves everything on. False when nothing will change until the machine says something new. */
  step(time: number, passed: number): boolean {
    if (this.#isStale) this.#arrange();
    let moving = this.threads.step(time);
    if (this.#moveItems(passed)) {
      moving = true;
      this.clothVersion++;
    }
    for (const pot of this.pots.values()) {
      if (pot.bubbles.step(time, passed, pot.radius)) moving = true;
      if (approach(pot, 'heat', pot.warmth, passed / 260, 0.004)) moving = true;
    }
    return moving;
  }

  #moveItems(passed: number): boolean {
    let moved = false;
    const share = passed / 120;
    for (const items of [this.pots, this.spots] as Map<string, Item>[]) {
      for (const [id, item] of items) {
        const [x, y, shown] = [approach(item, 'x', item.target.x, share), approach(item, 'y', item.target.y, share), approach(item, 'shown', item.gone ? 0 : 1, share, 0.005)];
        if (x || y || shown) moved = true;
        if (item.gone && item.shown === 0) items.delete(id);
      }
    }
    for (const pot of this.pots.values()) {
      const [radius, weight] = [approach(pot, 'radius', pot.size, share), approach(pot, 'weight', pot.load, share, 0.004)];
      if (radius || weight) moved = true;
    }
    return moved;
  }

  #arrange(): void {
    this.#isStale = false;
    const pots = [...this.pots.values()].filter(({ gone }) => !gone);
    const links = [...this.#links.values()].map(({ link }) => link).filter(({ client, server }) => this.#isThere(client) && (isHost(server) || this.#isThere(server)));
    const { places, bounds } = layOut(
      pots.map(({ container: { id, networks, needs, ports }, size }) => ({
        id,
        radius: size,
        networks,
        calls: [...new Set([...needs, ...links.filter(({ client, server }) => client === id && this.pots.has(server)).map(({ server }) => server)])],
        ports: ports.map(({ outside }) => portNode(outside)),
        hosts: links.filter(({ client, server }) => client === id && isHost(server)).map(({ server }) => ({ id: server, name: nameOfHost(server) })),
      })),
      this.aspect,
    );
    this.bounds = pots.length ? bounds : EMPTY;
    for (const pot of pots) place(pot, places.get(pot.container.id)!);
    this.#arrangeSpots(pots, places);
    this.#arrangeCloth(pots);
    this.#sags.clear();
    this.layoutVersion++;
    this.clothVersion++;
  }

  speedOf(link: string): { sent: number; received: number } {
    return this.#traffic.speedOf(link);
  }

  readonly #isThere = (id: string): boolean => id.startsWith('port/') || this.pots.get(id)?.gone === false;

  #arrangeSpots(pots: Pot[], places: Map<string, Place>): void {
    for (const spot of this.spots.values()) spot.gone = !places.has(spot.id);
    const ends = pots.flatMap(({ container: { id, ports } }) => [
      ...ports.map(({ outside }) => ({ id: portNode(outside), kind: 'port' as const, label: String(outside), container: id })),
      ...[...places.keys()].filter((key) => key.startsWith(`host/${id}/`)).map((key) => ({ id: key, kind: 'host' as const, label: nameOfHost(key), container: id })),
    ]);
    for (const end of ends) {
      let spot = this.spots.get(end.id);
      if (!spot) this.spots.set(end.id, (spot = { ...end, x: NaN, y: NaN, radius: 0, target: { x: 0, y: 0 }, shown: 0, gone: false }));
      Object.assign(spot, end);
      place(spot, places.get(end.id)!);
    }
  }

  /** The cloth has to hold together, so it spans from each container to the closest one that is part of it already. */
  #arrangeCloth(pots: Pot[]): void {
    this.#spans = this.#networks.flatMap(({ id, members: ids }) => {
      const members = pots.filter(({ container }) => ids.includes(container.id));
      const [first, ...rest] = members;
      if (!first) return [];
      if (!this.#angles.has(id)) this.#angles.set(id, 0.32 + this.#angles.size * 2.4);
      const pairs: [Pot, Pot][] = [];
      const joined = [first];
      while (rest.length) {
        let best = { from: first, index: 0, distance: Infinity };
        for (const from of joined) {
          for (const [index, to] of rest.entries()) {
            const distance = Math.hypot(from.target.x - to.target.x, from.target.y - to.target.y);
            if (distance < best.distance) best = { from, index, distance };
          }
        }
        const next = rest.splice(best.index, 1)[0]!;
        joined.push(next);
        pairs.push([best.from, next]);
      }
      return [{ network: id, members, pairs, others: pots.filter((pot) => !members.includes(pot)) }];
    });
  }

  /** The place for the network's name: above its highest container, but not above one that is in another network too. */
  topOf(network: string): (Place & { shown: number }) | undefined {
    const span = this.#spans.find((each) => each.network === network);
    if (!span) return undefined;
    const own = span.members.filter(({ container }) => container.networks.length === 1);
    const top = (own.length ? own : span.members).reduce((best, pot) => (pot.y - pot.radius < best.y - best.radius - 1 ? pot : best));
    return { x: top.x, y: top.y - top.radius - HEM, shown: shownOf(span.members) };
  }

  paint(frame: Frame, palette: Palette, time: number): void {
    frame.clear();
    if (this.#woven !== this.clothVersion) this.#paintCloth(frame);
    this.#woven = this.clothVersion;
    this.#paintPorts(frame, palette, time);
    this.#paintThreads(frame, palette, time);
    this.#paintLooseEnds(frame, palette, time);
    for (const spot of this.spots.values()) paintSpot(frame, palette, spot);
    for (const pot of this.pots.values()) paintPot(frame, palette, pot, this.still ? undefined : time);
  }

  #paintCloth(frame: Frame): void {
    frame.clearCloths();
    for (const { network, members, pairs, others } of this.#spans) {
      const cloth = frame.cloth(this.#angles.get(network)!, shownOf(members));
      for (const pot of members) cloth.under(pot, (pot.radius + HEM) * pot.shown, pot.weight * pot.shown, pot.radius * 1.5);
      for (const [from, to] of pairs) cloth.between(from, to, WAIST * Math.min(from.shown, to.shown));
      for (const pot of others) cloth.keepAway(pot, (pot.radius + KEEP_AWAY) * pot.shown);
      cloth.end();
    }
  }

  /** A thread that waits: a published port leads to its container, whether somebody is connected or not. */
  #paintPorts(frame: Frame, { silk }: Palette, time: number): void {
    for (const spot of this.spots.values()) {
      const pot = this.pots.get(spot.container);
      if (spot.kind !== 'port' || !pot) continue;
      // A connection takes its place.
      const taken = Math.max(0, ...(this.threads.bundles.get(`${spot.id}>${pot.container.id}`)?.threads ?? []).map((thread) => (thread ? reachOf(thread, time) * holdOf(thread, time) : 0)));
      if (taken < 1) frame.ribbon(hang(spot, pot, 0), 0, 1, 1, silk, WAITING * (1 - taken) * Math.min(spot.shown, pot.shown));
    }
  }

  readonly #knot = (id: string): Knot | undefined => this.pots.get(id) ?? this.spots.get(id);

  #sagOf(link: Link, from: Knot, to: Knot): number {
    let sag = this.#sags.get(link.id);
    if (sag === undefined) this.#sags.set(link.id, (sag = sagAround(from, to, this.pots.values())));
    return sag;
  }

  #paintThreads(frame: Frame, palette: Palette, time: number): void {
    this.drawn = [];
    const curves = new Map<object, Curve>();
    for (const bundle of this.threads.bundles.values()) {
      const [from, to] = [this.#knot(bundle.link.client), this.#knot(bundle.link.server)];
      if (!from || !to) continue;
      const first = this.#sagOf(bundle.link, from, to);
      const near = this.pointed === undefined || this.pointed === bundle.link.id ? 1 : 0.35;
      for (const [i, thread] of bundle.threads.entries()) {
        if (!thread) continue;
        const hold = holdOf(thread, time);
        if (hold <= 0 || time < thread.spun) continue;
        const swing = this.still ? 0 : swingOf(thread, time) * 4;
        const curve = hang(from, to, sagOf(first, i) + (1 - hold) * 22 + swing);
        const light = lightOf(thread, time);
        const color = mix(palette.silk, mix(palette.request, palette.reply, thread.reply), Math.min(1, light * 1.3));
        const strength = (IDLE + (1 - IDLE) * Math.min(1, light * 1.1)) * hold * near;
        frame.ribbon(curve, 0, this.still ? 1 : reachOf(thread, time), 1 + light * 0.7, color, strength);
        curves.set(thread, curve);
        this.drawn.push({ bundle, curve });
      }
    }
    if (!this.still) this.#paintSparks(frame, palette, time, curves);
  }

  #paintSparks(frame: Frame, palette: Palette, time: number, curves: Map<object, Curve>): void {
    for (const { pulse, thread, size, begun } of this.threads.sparks) {
      const curve = curves.get(thread);
      if (!curve || !begun) continue;
      const head = headOf(pulse, time);
      const color = pulse.reply ? palette.reply : palette.request;
      const place = (t: number) => (pulse.reply ? 1 - t : t);
      frame.spark(curve, place(Math.max(0, head - TAIL)), place(Math.min(1, head)), 1.6 + size * 2.2, color);
      if (head > 1) continue;
      const at = pointOn(curve, place(head));
      // It comes up at one end and goes down at the other.
      const strength = Math.min(1, head * 8, (1 - head) * 8);
      if (palette.glows) frame.glow(at, 0, 9 + size * 11, color, 0.5 * strength);
      frame.light(at, (0.35 + size) * strength, pulse.reply);
    }
  }

  /** Where a connection was refused, the thread does not reach the other side. */
  #paintLooseEnds(frame: Frame, palette: Palette, time: number): void {
    const refused = new Map<string, Refusal>();
    this.refused = refused;
    for (const refusal of this.threads.refusals.values()) {
      const { link, target } = refusal;
      if (time < refusal.since) continue;
      if (refusal.last >= (refused.get(target)?.last ?? 0)) refused.set(target, refusal);
      const [from, to] = link ? [this.#knot(link.client), this.#knot(link.server)] : [];
      if (!link || !from || !to) continue;
      const curve = fallShort(hang(from, to, this.#sagOf(link, from, to)));
      const reach = this.still ? 1 : 1 - (1 - Math.min(1, (time - refusal.since) / ATTEMPT)) ** 3;
      const strength = Math.min(1, refusalLeft(refusal, time) / 400);
      frame.ribbon(curve, 0, reach, 1.3, palette.bad, 0.8 * strength);
      if (reach > 0.98) frame.ring(curve[3], 3, 1.4, palette.bad, strength);
      // Another attempt runs along the same thread.
      const head = (time - refusal.last) / ATTEMPT;
      if (!this.still && refusal.count > 1 && head > 0 && head < 1 + TAIL) frame.spark(curve, Math.max(0, head - TAIL), Math.min(1, head), 3, palette.bad);
    }
  }
}

/** Those that have started and ended since the line before. */
function shortProcesses({ events }: Machine): { container: string; parent: number; start: number }[] {
  const started = new Map<string, { parent: number; start: number }>();
  return events.flatMap((event) => {
    const { container, pid, time, type } = event;
    const key = `${container}/${pid}`;
    if (type === 'fork') started.set(key, { parent: event.parent, start: time + DELAY });
    const known = type === 'exit' && started.get(key);
    return known ? [{ container, ...known }] : [];
  });
}

function newPot(container: MapContainer): Pot {
  return { container, bubbles: new Bubbles(), x: NaN, y: NaN, target: { x: 0, y: 0 }, radius: 0, size: containerRadius([], 0), shown: 0, gone: false, heat: 0, warmth: 0, weight: 0, load: 0 };
}

/** Cloth is there as long as one of its containers is. */
const shownOf = (members: Pot[]): number => Math.max(...members.map(({ shown }) => shown));

/** Something new is at its place at once. */
function place(item: Item, target: Place): void {
  item.target = target;
  if (Number.isNaN(item.x)) Object.assign(item, target);
}

/** Moves a number towards a goal. True if it has changed. */
function approach<Key extends string>(item: Record<Key, number>, key: Key, goal: number, share: number, close = 0.05): boolean {
  const now = item[key];
  if (now === goal) return false;
  const next = now + (goal - now) * (1 - Math.exp(-share));
  item[key] = Math.abs(goal - next) < close ? goal : next;
  return true;
}

/** Heavy containers pull more, but not by much: 4 MiB are 0.2, 100 MiB 0.4 and 1 GiB 0.55. In steps, so that it mostly stays the same. */
const weightOf = (memory: number): number => (memory > 0 ? Math.round(Math.min(0.6, 0.1 + Math.log2(1 + memory / 2 ** 20) * 0.045) * 25) / 25 : 0.08);

const isHost = (id: string): boolean => id.startsWith('host/');
const nameOfHost = (id: string): string => id.slice(id.indexOf('/', 5) + 1);

/** The first part of a thread, until shortly before what it could not reach. Its end hangs down. */
function fallShort(curve: Curve): Curve {
  const [from, bend, , to] = curve;
  const end = pointOn(curve, Math.min(0.9, Math.max(0.55, 1 - GAP / Math.hypot(to.x - from.x, to.y - from.y))));
  const [dx, dy] = [end.x - from.x, end.y - from.y];
  return [from, { x: from.x + (bend.x - from.x) * 0.6, y: from.y + dy * 0.3 }, { x: from.x + dx * 0.95, y: end.y - 6 }, { x: end.x, y: end.y + 20 }];
}

function paintSpot(frame: Frame, { silk, pot }: Palette, spot: Spot): void {
  frame.disc(spot, 3.4, pot, spot.shown);
  frame.ring(spot, 3.4, 1.2, silk, 0.9 * spot.shown);
}

/** `time` is for what comes and goes. Without it, everything stays calm. */
function paintPot(frame: Frame, palette: Palette, pot: Pot, time: number | undefined): void {
  const { shown, heat, container, bubbles } = pot;
  const radius = pot.radius * shown;
  const isAwake = isRunning(container.status) || container.status === 'paused' || container.status === 'again' || isUnderWay(container.status);
  const rim = container.status === 'failed' ? palette.bad : palette.rim;
  const strength = (isAwake ? 1 : 0.55) * shown;
  for (const side of [-1, 1]) frame.ring({ x: pot.x + side * (radius + EAR * 0.35), y: pot.y }, EAR, 1.3, rim, 0.75 * strength);
  frame.disc(pot, radius, palette.pot, shown);
  if (heat > 0.02) frame.ember(pot, radius, palette.heat(0.35 + heat * 0.25), Math.min(0.7, heat) * shown);
  const isStill = container.status === 'paused';
  for (const bubble of bubbles.all.values()) {
    const at = { x: pot.x + bubble.x * shown, y: pot.y + bubble.y * shown };
    const size = Math.max(0, bubble.radius * shown);
    const warm = Math.min(1, bubble.heat * 6);
    const color = mix(palette.bubble, palette.heat(bubble.heat), warm);
    frame.disc(at, size, color, (isStill ? 0.3 : 0.55 + 0.4 * warm) * shown);
    frame.ring(at, Math.max(0, size - 0.5), 1, color, (isStill ? 0.5 : 1) * shown);
  }
  for (const each of time === undefined ? [] : bubbles.bursts) {
    const { up, burst } = phasesOf(each, time!);
    if (up === 0 || burst === 1) continue;
    const at = { x: pot.x + each.x, y: pot.y + each.y };
    const size = each.radius * up * (1 + 0.6 * burst);
    if (burst === 0) frame.disc(at, size, palette.bubble, 0.55 * shown);
    frame.ring(at, Math.max(0, size - 0.5), 1, palette.bubble, (1 - burst) * shown);
  }
  frame.ring(pot, radius, 1.5, rim, strength, container.status === 'created' ? 18 : 0);
  if (isAwake) frame.ring(pot, radius - 3.4, 0.8, rim, 0.3 * strength);
}
