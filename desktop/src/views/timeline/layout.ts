// Where everything hangs on the thread. The present is at the top, and what is older hangs further
// down. Whatever people search for has a row: what happened, and moments with a name. The time in
// between gets a little room, more for a longer time, but never as much as it would need on a scale.

import type { Moment, MomentEvent } from '@cauldron/api-client';
import { ago, time as clockTime } from '../../model/format.ts';
import { chronicle, type Happening } from './chronicle.ts';

export const ROW = 24;
/** Where the present is. Above it, there are only the loose ends of the thread. */
export const TOP = 22;
const MARK = 20;
/** For the moment where a branch begins, so that the branch has room beside it. */
const SPLIT = 20;
/** A branch needs this much height to leave the thread and to run beside it. */
export const CURVE = 18;
/** The loose ends of a branch that was left. */
const LOOSE = 10;

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** Part of the thread: either the way to the present, or a branch that was left. */
export interface Strand {
  /** Stays the same while the strand grows. */
  id: string;
  /** The oldest first. */
  moments: Moment[];
  /** Where it split off. Undefined for the first one, and for a moment from a file. */
  from: { strand: Strand; moment: Moment } | undefined;
  /** When it leaves that strand on the picture. */
  split: { time: number; isLate: boolean } | undefined;
  happenings: Happening[];
  /** Whether the present is at its end. */
  isTrunk: boolean;
  /** 0 is the thread itself. */
  lane: number;
  /** Its newer end. */
  top: number;
  /** Where it leaves the strand that it comes from, or where it begins. */
  bottom: number;
}

export type RowKind = 'happening' | 'name' | 'left' | 'mark' | 'day';

export interface Row {
  key: string;
  kind: RowKind;
  /** Its middle. */
  y: number;
  time: number;
  words: string;
  detail: string;
  strand: Strand;
  /** What somebody means who points at the row: this moment, or the last one before it happened. */
  moment: Moment | undefined;
  happening?: Happening;
}

export interface Knot {
  moment: Moment;
  strand: Strand;
  y: number;
}

export interface Layout {
  rows: Row[];
  strands: Strand[];
  /** The newest first. */
  knots: Knot[];
  /** Where the thread begins, or where the rest is wound up. */
  bottom: number;
  /** Everything from here on stays where it is while time goes on. */
  settled: number;
  /** What has no room here. */
  older: { moments: number; since: number } | undefined;
  yOf(time: number): number;
  timeOf(y: number): number;
}

export interface LayoutInput {
  moments: readonly Moment[];
  current: string | null;
  /** What has happened since the last moment. */
  since: readonly MomentEvent[];
  now: number;
  /** How many rows to show. */
  most: number;
}

/** Something with a place of its own on the thread. */
interface Item {
  time: number;
  height: number;
  row?: Omit<Row, 'y'>;
}

export function layout({ moments, current, since, now, most }: LayoutInput): Layout {
  const strands = strandsOf(moments, current, since);
  // A moment that was saved at the same time as something happened comes after it.
  const all = strands.flatMap((strand) => [...rowsOf(strand, moments, current)]).sort((a, b) => b.time - a.time || Number(a.kind === 'happening') - Number(b.kind === 'happening'));
  // A few more are not worth another click.
  const shown = all.length > most + 8 ? all.slice(0, most) : all;
  /** Everything from here on is wound up. */
  const cut = all[shown.length]?.time ?? -Infinity;
  const visible = moments.filter(({ time }) => time > cut);

  const items: Item[] = shown.map((row) => ({ time: row.time, height: ROW, row }));
  for (const { split } of strands) if (split && split.time > cut) items.push({ time: split.time, height: SPLIT });
  items.sort((a, b) => b.time - a.time);

  const trunk = strands.find(({ isTrunk }) => isTrunk)!;
  const placed = withMarks(items, visible, trunk, now, cut);
  const { yOf, timeOf, bottom, rows } = place(placed, now, cut === -Infinity ? (moments[0]?.time ?? now) : cut);
  const settled = rows.find(({ key }) => !key.startsWith('ago '))?.y ?? bottom;
  const present = strands.filter(({ isTrunk, moments }) => isTrunk || moments.at(-1)!.time > cut);
  measure(present, yOf, bottom);
  giveLanes(present);
  const strandOf = new Map(present.flatMap((strand) => strand.moments.map(({ id }) => [id, strand])));
  return {
    rows,
    strands: present,
    knots: visible.toReversed().map((moment) => ({ moment, strand: strandOf.get(moment.id)!, y: yOf(moment.time) })),
    bottom,
    settled,
    older: cut === -Infinity ? undefined : { moments: moments.length - visible.length, since: moments[0]?.time ?? cut },
    yOf,
    timeOf,
  };
}

/**
 * Takes the tree of moments apart. A strand goes on with the moment that leads to the present, and
 * otherwise with the one that people went on with last.
 */
export function strandsOf(moments: readonly Moment[], current: string | null, since: readonly MomentEvent[] = []): Strand[] {
  const byId = new Map(moments.map((moment) => [moment.id, moment]));
  const toPresent = new Set<string>();
  for (let id = current; id !== null && byId.has(id) && !toPresent.has(id); id = byId.get(id)!.parent) toPresent.add(id);

  const newest = new Map<string, number>();
  for (const { id, parent, time } of moments.toReversed()) {
    const last = Math.max(time, newest.get(id) ?? 0);
    newest.set(id, last);
    if (parent !== null) newest.set(parent, Math.max(last, newest.get(parent) ?? 0));
  }
  const rank = ({ id }: Moment) => (toPresent.has(id) ? Infinity : newest.get(id)!);
  const next = new Map<string, Moment>();
  for (const moment of moments) {
    // The present goes on from `current`, so everything else that did is a branch.
    if (moment.parent === null || moment.parent === current) continue;
    const other = next.get(moment.parent);
    if (!other || rank(moment) > rank(other)) next.set(moment.parent, moment);
  }

  const strandOf = new Map<string, Strand>();
  const strands: Strand[] = [];
  const begin = (id: string, isTrunk: boolean, from?: Strand['from']) => {
    const strand: Strand = { id, moments: [], from, split: undefined, happenings: [], isTrunk, lane: 0, top: 0, bottom: 0 };
    strands.push(strand);
    return strand;
  };
  for (const moment of moments) {
    const parent = moment.parent === null ? undefined : byId.get(moment.parent);
    const before = parent && strandOf.get(parent.id);
    const strand = before && next.get(parent.id) === moment ? before : begin(moment.id, false, before && { strand: before, moment: parent });
    strand.moments.push(moment);
    if (moment.id === current) strand.isTrunk = true;
    strandOf.set(moment.id, strand);
  }
  if (!strands.some(({ isTrunk }) => isTrunk)) begin('present', true);
  for (const strand of strands) {
    strand.happenings = chronicle([...strand.moments.flatMap(({ events }) => events), ...(strand.isTrunk ? since : [])]);
    strand.split = splitOf(strand, moments);
  }
  return strands;
}

function splitOf({ from, moments: [first], happenings }: Strand, moments: readonly Moment[]): Strand['split'] {
  if (!from) return undefined;
  const { strand, moment } = from;
  const isBetween = ({ time }: Moment) => time > moment.time && time < first!.time;
  // Two attempts from the same moment are one after the other, and not side by side. That is possible
  // as long as the strand that they leave has nothing in between.
  if (!moments.some(isBetween) || strand.moments.some(isBetween)) return { time: moment.time, isLate: false };
  return { time: Math.min(first!.time, happenings[0]?.time ?? Infinity) - 1, isLate: true };
}

function* rowsOf(strand: Strand, moments: readonly Moment[], current: string | null): Generator<Omit<Row, 'y'>> {
  for (const happening of strand.happenings) {
    const { time, words, detail } = happening;
    yield { key: `${time} ${happening.kind}`, kind: 'happening', time, words, detail, strand, happening, moment: momentBefore(strand, time) };
  }
  for (const moment of strand.moments) {
    const { id, name, time, cause } = moment;
    const isEnd = moment === strand.moments.at(-1) && !strand.isTrunk;
    if (name !== null || cause === 'file') yield { key: `${id} name`, kind: 'name', time, words: name ?? 'Opened from a file', detail: '', strand, moment };
    // Once somebody has undone it, nobody has left anything here.
    if (cause === 'restore' && isEnd && !moments.some(({ parent }) => parent === id)) {
      const to = wentTo(moment, moments, current);
      yield { key: `${id} left`, kind: 'left', time, words: `Went ${to?.cause === 'file' ? '' : 'back '}to ${titleOf(to)}`, detail: '', strand, moment };
    }
  }
}

/** The way from the end of a strand back to the beginning: each strand, and until when it was on it. */
export function* wayBack(strand: Strand): Generator<{ strand: Strand; until: number }> {
  let until = Infinity;
  for (let at: Strand | undefined = strand; at; at = at.from?.strand) {
    yield { strand: at, until };
    until = at.from?.moment.time ?? 0;
  }
}

/** The last one before this time that leads to this strand. */
function momentBefore(strand: Strand, time: number): Moment | undefined {
  for (const { strand: { moments }, until } of wayBack(strand)) {
    // Every row asks for one, and a strand can have many.
    let [low, high] = [0, moments.length];
    while (low < high) {
      const middle = (low + high) >> 1;
      if (moments[middle]!.time < time && moments[middle]!.time <= until) low = middle + 1;
      else high = middle;
    }
    if (low > 0) return moments[low - 1];
  }
  return strand.moments[0];
}

/** Where the machine went right after this moment was saved. */
function wentTo({ time }: Moment, moments: readonly Moment[], current: string | null): Moment | undefined {
  const next = moments.find((moment) => moment.time > time && moment.cause !== 'file');
  const id = next ? next.parent : current;
  return moments.find((moment) => moment.id === id);
}

/** A name, or the time without seconds, as people would say it. */
const titleOf = (moment: Moment | undefined): string => (moment ? (moment.name ?? clockTime(moment.time).replace(/:\d\d$/, '')) : 'an earlier time');

// --- Marks for the time ----------------------------------------------------------------------

/** How long ago the marks between the present and the last row are. */
const AGES = [1 * MINUTE, 5 * MINUTE, 15 * MINUTE, 1 * HOUR, 3 * HOUR, 12 * HOUR, 1 * DAY, 3 * DAY, 7 * DAY];
const STEPS = [5 * MINUTE, 10 * MINUTE, 15 * MINUTE, 30 * MINUTE, 1 * HOUR, 2 * HOUR, 3 * HOUR, 6 * HOUR, 12 * HOUR, 1 * DAY];
const MOST_MARKS = 3;
/** With fewer moments, there is nothing to choose from. */
const WORTH_MARKS = 6;

/**
 * Long times in which nothing happened get marks, so that people find `15:30` too. Up to the last row,
 * marks say how long ago something is. So they stay where they are while time goes on.
 */
function withMarks(items: Item[], moments: readonly Moment[], strand: Strand, now: number, cut: number): Item[] {
  const result: Item[] = [];
  const between = (from: number, to: number) => moments.filter(({ time }) => time > from && time <= to);
  const mark = (time: number, key: string, words: string, kind: 'mark' | 'day' = 'mark'): Item => ({ time, height: MARK, row: { key, kind, time, words, detail: '', strand, moment: moments.findLast((moment) => moment.time <= time) } });
  const first = Math.max(cut, moments[0]?.time ?? now);
  let last = now;
  const add = (item: Item) => {
    if (dayOf(item.time) !== dayOf(last)) result.push(mark(dayOf(last), `day ${dayOf(item.time)}`, dayName(item.time, now), 'day'));
    result.push(item);
    last = item.time;
  };
  for (const item of [...items, { time: first, height: 0 }]) {
    const passed = last - item.time;
    if (last === now) {
      for (const age of AGES) if (passed >= 1.5 * age && between(now - age, last).length > 0) add(mark(now - age, `ago ${age}`, ago(age)));
    } else if (passed >= 15 * MINUTE && between(item.time, last).length >= WORTH_MARKS) {
      for (const time of roundTimes(item.time, last)) add(mark(time, `at ${time}`, ''));
    }
    if (item.height > 0) add(item);
  }
  return result;
}

/** The newest first. */
function roundTimes(from: number, to: number): number[] {
  const zone = new Date(to).getTimezoneOffset() * MINUTE;
  const count = (step: number) => Math.floor((to - zone - 1) / step) - Math.floor((from - zone) / step);
  const step = STEPS.find((step) => count(step) <= MOST_MARKS) ?? STEPS.at(-1)!;
  const last = Math.floor((to - zone - 1) / step) * step + zone;
  return Array.from({ length: count(step) }, (_, i) => last - i * step);
}

const dayOf = (time: number): number => new Date(time).setHours(0, 0, 0, 0);

const weekday = new Intl.DateTimeFormat('en-GB', { weekday: 'long', day: 'numeric', month: 'long' });

function dayName(time: number, now: number): string {
  return dayOf(time) === dayOf(dayOf(now) - 1) ? 'Yesterday' : weekday.format(time);
}

// --- Places ----------------------------------------------------------------------------------

/** The room for the time between two rows, for the moments that were saved in it. */
const gap = (passed: number): number => Math.min(28, 4 * Math.log2(1 + passed / 20_000));

function place(items: Item[], now: number, begin: number): { rows: Row[]; bottom: number; yOf(time: number): number; timeOf(y: number): number } {
  // The newest first: times get lower, and places get higher.
  const times = [now];
  const places = [TOP];
  const rows: Row[] = [];
  let edge = TOP + ROW / 2;
  let last = now;
  /** The time until now grows all the time, and nothing should move because of that. */
  let isRecent = true;
  for (const { time, height, row } of items) {
    // A mark is there for the time, so it needs no other room for it.
    edge += isRecent || row?.kind === 'mark' ? 6 : gap(last - time);
    const y = Math.round(edge + height / 2);
    if (row) rows.push({ ...row, y });
    times.push(Math.min(time, last));
    places.push(y);
    edge += height;
    last = time;
    isRecent = row?.key.startsWith('ago ') ?? false;
  }
  const bottom = Math.round(edge + 8 + (isRecent ? 28 : gap(last - begin)));
  times.push(Math.min(begin, last) - 1);
  places.push(bottom);

  const between = (value: number, from: readonly number[], to: readonly number[], isPast: (found: number) => boolean) => {
    let [low, high] = [0, from.length - 1];
    while (low < high) {
      const middle = (low + high) >> 1;
      if (isPast(from[middle]!)) high = middle;
      else low = middle + 1;
    }
    if (low === 0) return to[0]!;
    const [a, b] = [from[low - 1]!, from[low]!];
    const share = a === b ? 0 : Math.min(1, Math.max(0, (value - a) / (b - a)));
    return to[low - 1]! + (to[low]! - to[low - 1]!) * share;
  };
  return {
    rows,
    bottom,
    yOf: (time) => between(time, times, places, (found) => found <= time),
    timeOf: (y) => between(y, places, times, (found) => found >= y),
  };
}

function measure(strands: Strand[], yOf: (time: number) => number, bottom: number): void {
  for (const strand of strands) {
    const { split, moments, isTrunk } = strand;
    strand.top = isTrunk ? TOP : yOf(moments.at(-1)!.time);
    if (split) strand.bottom = Math.max(strand.top + CURVE, yOf(split.time) + (split.isLate ? CURVE / 2 : 0));
    else strand.bottom = moments[0] ? yOf(moments[0].time) : bottom;
  }
}

/** Branches that are beside each other get lanes of their own, and shorter ones are further inside. */
function giveLanes(strands: Strand[]): void {
  const depth = ({ from }: Strand): number => (from ? 1 + depth(from.strand) : 0);
  const lanes: { top: number; bottom: number }[][] = [];
  for (const strand of strands.filter(({ isTrunk }) => !isTrunk).sort((a, b) => depth(a) - depth(b) || a.bottom - a.top - (b.bottom - b.top))) {
    const own = { top: strand.top - LOOSE, bottom: strand.bottom };
    let lane = lanes.findIndex((others) => others.every(({ top, bottom }) => own.bottom < top || own.top > bottom));
    if (lane < 0) lane = lanes.push([]) - 1;
    lanes[lane]!.push(own);
    strand.lane = lane + 1;
  }
}

// --- Finding -----------------------------------------------------------------------------------

/** Also for a moment that is wound up. Undefined if it is gone. */
export function knotOf({ knots, strands, yOf }: Layout, id: string | undefined): Knot | undefined {
  if (id === undefined) return undefined;
  const knot = knots.find(({ moment }) => moment.id === id);
  if (knot) return knot;
  for (const strand of strands) {
    const moment = strand.moments.find((moment) => moment.id === id);
    if (moment) return { moment, strand, y: yOf(moment.time) };
  }
  return undefined;
}

/** The machine removes moments that are close together. Whoever looks at one of them gets the one before it. */
export function findAgain(layout: Layout, { moment, strand }: { moment: Moment; strand?: Strand }): Knot | undefined {
  const known = knotOf(layout, moment.id);
  // A new one is not in the list yet.
  if (known || moment.time > (layout.knots[0]?.moment.time ?? 0)) return known;
  const own = layout.strands.find(({ id }) => id === strand?.id) ?? layout.strands.find(({ isTrunk }) => isTrunk)!;
  return knotOf(layout, momentBefore(own, moment.time)?.id);
}

/**
 * Where the line goes that separates what stays from what comes undone: below everything that happened
 * later, and above the rest. So it never goes through a row, but it can be a little beside the knot.
 */
export function horizonOf({ rows }: Layout, { moment, y }: Knot): number {
  const later = rows.findLast(({ time }) => time > moment.time)?.y ?? -Infinity;
  const earlier = rows.find(({ time }) => time <= moment.time)?.y ?? Infinity;
  return Math.min(Math.max(y, later + ROW / 2), earlier - ROW / 2);
}

/** What somebody means who points at the thread. Named moments are easier to hit. */
export function knotAt({ knots }: Layout, y: number, lane: number): Knot | undefined {
  const distance = (knot: Knot) => Math.abs(knot.y - y) + 7 * Math.abs(knot.strand.lane - lane) - (knot.moment.name === null ? 0 : 5);
  let best: Knot | undefined;
  for (const knot of knots) if (!best || distance(knot) < distance(best)) best = knot;
  return best;
}

/** Whether the machine at this moment, or now, has been there. */
export function onTheWay({ strands }: Layout, looked: Knot | undefined): (strand: Strand, time: number) => boolean {
  const untils = new Map<Strand, number>();
  for (const { strand, until } of wayBack(looked?.strand ?? strands.find(({ isTrunk }) => isTrunk)!)) untils.set(strand, Math.min(until, looked?.moment.time ?? Infinity));
  return (strand, time) => time <= (untils.get(strand) ?? -Infinity);
}

// --- Words -----------------------------------------------------------------------------------

/** `before worker-2 exited with 137`, or `after npm run migrate`, whatever is closer. */
export function whereabouts(strand: Strand, moment: Pick<Moment, 'time'>): string {
  const next = strand.happenings.find(({ time }) => time > moment.time);
  let last: Happening | undefined;
  for (const { strand: { happenings }, until } of wayBack(strand)) last ??= happenings.findLast(({ time, end }) => end <= moment.time && time <= until);
  if (next && (!last || next.time - moment.time <= moment.time - last.end)) return `before ${next.phrase}`;
  return last ? `after ${last.phrase}` : '';
}
