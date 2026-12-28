// How all stores were at earlier moments, so that a running machine can go back. See "Disk" in
// docs/saving.md.
//
// The files of the stores always have the present. Between two moments that follow each other
// is a step: what is different between them. A step has the contents of the end that is farther
// away from the present. Going over a step exchanges them with what is in the files, so moments
// stay valid whichever way the present moves, and there can be several branches.
//
// Blocks of steps are in a file of their own, `moments.data`. Nothing of this is needed after
// a restart, except when the machine stops in the middle of going back: see `#finish`.

import { GrowingFile, isLeft, type SharedRoom } from './shared-room.ts';
import { type Access, ENOENT, ENOSPC, type OpenStore, type StoreFolder, StoreError, type Room } from './stores.ts';

const BLOCK = 4096;
/** How many blocks to copy at once. */
const MANY = 256;

const DATA = 'moments.data';
const PLAN = 'moments.plan';
/** Whole stores that belong to a step have names that begin like this. */
const GONE = 'gone-';

/** How a store is at the farther end of a step. */
interface Other {
  /** 0 is the same as no store at all. */
  size: number;
  /** Blocks that are different there, and at which place of `moments.data` they are. */
  blocks: Map<number, number>;
  /** All of it is a file with this name. Then there are no blocks. */
  whole: string | null;
}

/** By the names of the stores. */
type Step = Map<string, Other>;

interface Moment {
  before: Moment | null;
  /** What is between this moment and the one before it. */
  step: Step;
  /** Nobody wants to go there any more, but several branches meet here, or somebody reads it. */
  isForgotten: boolean;
  readers: number;
}

/** What the files have to become. */
type Plan = { name: string; size: number; blocks: [block: number, place: number][]; whole: string | null }[];

/** The name and the size of a store. */
export type StoreSize = [name: string, size: number];

/** How the stores were at a moment. */
export interface Look {
  /** Those that had something in them. */
  stores: StoreSize[];
  /** All of it has to be inside of the store. */
  read(name: string, to: Uint8Array, at: number): Promise<void>;
  close(): Promise<void>;
}

const isOurs = (name: string): boolean => name === DATA || name === PLAN || name.startsWith(GONE);

/**
 * Whether a store goes back with the machine. Those of images never change. Volumes whose names begin
 * with a dot are Cauldron's own, such as the one with people's logins: a server may have replaced an
 * old one in the meantime.
 */
export const goesBack = (name: string): boolean => /^(container-|volume-[^.])/.test(name);

/** In bytes. If less is left, the present needs it more than the past. */
const ROOM_FOR_PAST = 500e6;

export class StoreHistory implements StoreFolder {
  readonly #folder: StoreFolder;
  readonly #room: SharedRoom | undefined;
  /** What was kept counts for the size of the disk. */
  readonly #growth: GrowingFile;
  readonly #moments = new Map<number, Moment>();
  /** Also those that are forgotten. */
  readonly #all = new Set<Moment>();
  #count = 0;
  /** The present is this moment, and what has changed since then. Null if nobody wants to go back. */
  #last: Moment | null = null;
  #changes: Step = new Map();
  /** Browsers do not open a file twice. */
  readonly #open = new Map<string, OpenStore>();

  #data: OpenStore | null = null;
  /** How many places `moments.data` has, and which of them nobody uses. */
  #places = 0;
  #free: number[] = [];
  /** While the stores go back, the places that become free. Whatever happens, they are still needed. */
  #later: number[] | null = null;
  /** How many files have got a new name. */
  #wholes = 0;

  /** Does the rest first, if the last machine stopped while it went back. */
  static async open(folder: StoreFolder, room?: SharedRoom): Promise<StoreHistory> {
    const history = new StoreHistory(folder, room);
    await history.#finish();
    return history;
  }

  private constructor(folder: StoreFolder, room: SharedRoom | undefined) {
    this.#folder = folder;
    this.#room = room;
    this.#growth = new GrowingFile(room);
  }

  // --- The present ------------------------------------------------------------------------

  /** Like every folder, this only returns a promise if it has to. */
  open(name: string, access: Access): OpenStore | Promise<OpenStore> {
    const store = this.#folder.open(name, access);
    if (access === 'read' || !goesBack(name)) return store;
    return store instanceof Promise ? store.then((store) => this.#watch(name, store)) : this.#watch(name, store);
  }

  #watch(name: string, store: OpenStore): OpenStore {
    this.#open.set(name, store);
    // It can be new, and nobody may ever write to it.
    if (store.size() === 0) this.#note(name, store, 0, 0);
    return {
      ...store,
      write: (from, at) => {
        this.#note(name, store, at, at + from.length);
        store.write(from, at);
      },
      resize: (size) => {
        this.#note(name, store, size, Infinity);
        store.resize(size);
      },
      close: () => {
        this.#open.delete(name);
        store.close();
      },
    };
  }

  /** Keeps what is going to be replaced, unless it is new since the last moment. */
  #note(name: string, store: OpenStore, start: number, end: number): void {
    if (!this.#last) return;
    try {
      let other = this.#changes.get(name);
      if (!other) this.#changes.set(name, (other = { size: store.size(), blocks: new Map(), whole: null }));
      if (this.#room && !isLeft(this.#room, ROOM_FOR_PAST)) throw new StoreError(ENOSPC, 'The present needs the room');
      const before = this.#places;
      if (!other.whole) this.#copy(store, other.blocks, start, Math.min(end, other.size));
      this.#growth.take((this.#places - before) * BLOCK);
    } catch {
      // Most likely there is no more room. What programs write now is worth more than the past.
      this.#forgetAll();
    }
  }

  async delete(name: string): Promise<void> {
    const other = this.#changes.get(name);
    const isNew = other && (other.whole !== null || other.size === 0);
    const isWanted = this.#last && goesBack(name) && !isNew;
    if (!isWanted || !(await this.#folder.list()).includes(name)) return this.#folder.delete(name);
    // As it was at the last moment, it stays there under another name.
    const whole = this.#newName();
    await this.#folder.rename(name, whole);
    await this.#use(whole, (store) => {
      if (other) this.#put(store, other);
      this.#changes.set(name, { size: store.size(), blocks: new Map(), whole });
    });
  }

  /** Publish a complete metadata file without losing the copy from the last moment. */
  async replaceMetadata(from: string, to: string): Promise<void> {
    if (this.#last && goesBack(to)) {
      try {
        await this.#use(to, (store) => this.#note(to, store, 0, Infinity), 'read');
      } catch (error) {
        if (!(error instanceof StoreError && error.number === ENOENT)) throw error;
      }
    }
    await this.rename(from, to);
  }

  async rename(from: string, to: string): Promise<void> {
    await this.#folder.rename(from, to);
    // At the last moment, there was no such store.
    if (this.#last && goesBack(to) && !this.#changes.has(to)) this.#changes.set(to, { size: 0, blocks: new Map(), whole: null });
  }

  /** The end. The next start deletes what is only there for moments. */
  close(): void {
    this.#data?.close();
    this.#data = null;
  }

  list(): string[] | Promise<string[]> {
    return this.#folder.list();
  }

  space(): Room | Promise<Room> {
    return this.#folder.space();
  }

  /** See `StoreFolder`. Without a reserve, nothing is known about the disk. */
  async keepReserve(room: number, isDiskFull: boolean): Promise<boolean> {
    return (await this.#folder.keepReserve?.(room, isDiskFull)) ?? true;
  }

  async releaseReserve(): Promise<void> {
    await this.#folder.releaseReserve?.();
  }

  async saveAgain(): Promise<string[]> {
    // What only moments needed was not open.
    this.#forgetAll();
    return (await this.#folder.saveAgain?.()) ?? [];
  }

  // --- Moments ------------------------------------------------------------------------------

  /** How many bytes all moments need. */
  get size(): number {
    const blocks = this.#places - this.#free.length;
    return this.#others().reduce((sum, { whole, size }) => sum + (whole ? size : 0), blocks * BLOCK);
  }

  /** The present becomes a moment. Returns its number. */
  async begin(): Promise<number> {
    this.#data ??= await this.#folder.open(DATA, 'change');
    this.#last = { before: this.#last, step: this.#changes, isForgotten: false, readers: 0 };
    this.#changes = new Map();
    this.#all.add(this.#last);
    this.#moments.set(++this.#count, this.#last);
    return this.#count;
  }

  #find(number: number): Moment {
    const moment = this.#moments.get(number);
    if (!moment) throw new StoreError(ENOENT, 'There was not enough room on the disk to keep this moment');
    return moment;
  }

  /** Throws if nobody can go to this moment. */
  check(number: number): void {
    this.#find(number);
  }

  /** Makes everything as it was at a moment. All stores have to be closed. */
  async setBack(number: number): Promise<void> {
    const target = this.#find(number);
    const plan = merge(this.#stepsTo(target));
    // If the machine stops anywhere behind this, `#finish` can do the rest.
    this.#data!.flush();
    await this.#writePlan(plan);
    this.#later = [];
    // The present is no moment, so nobody can come back to it.
    await this.#cross(this.#changes, { keeps: false });
    this.#changes = new Map();
    for (const moment of pathBetween(this.#last, target)) moment.step = await this.#cross(moment.step, { keeps: true });
    const last = this.#last;
    this.#last = target;
    for (const { name, size } of plan) if (size > 0) await this.#use(name, (store) => store.flush());
    await this.#folder.delete(PLAN);
    const later = this.#later;
    this.#later = null;
    this.#release(later);
    await this.#tidy(last);
  }

  /** Forgets a moment. What is between its neighbours stays. */
  async forget(number: number): Promise<void> {
    const moment = this.#find(number);
    this.#moments.delete(number);
    moment.isForgotten = true;
    await this.#tidy(moment);
  }

  /**
   * For reading how the stores were at a moment, while the present goes on. The moment stays
   * until `close`, also if somebody forgets it or if the stores are set back in between. Whoever
   * only needs some of the stores says which.
   */
  async look(number: number, wanted?: string[]): Promise<Look> {
    const moment = this.#find(number);
    const names = new Set([...(await this.#folder.list()), ...this.#stepsTo(moment).flatMap((step) => [...step.keys()])]);
    const stores: StoreSize[] = [];
    for (const name of wanted?.filter((name) => names.has(name)) ?? [...names].filter(goesBack)) {
      const other = this.#stepsTo(moment).findLast((step) => step.has(name))?.get(name);
      const size = other ? other.size : await this.#use(name, (store) => store.size(), 'read');
      if (size > 0) stores.push([name, size]);
    }
    moment.readers++;
    return {
      stores,
      read: (name, to, at) => this.#readAt(moment, name, to, at),
      close: async () => {
        moment.readers--;
        await this.#tidy(moment);
      },
    };
  }

  /** Reads a part of a store as it was at a moment. */
  async #readAt(moment: Moment, name: string, to: Uint8Array, at: number): Promise<void> {
    if (!this.#all.has(moment)) throw new StoreError(ENOSPC, 'There was not enough room for this moment');
    const others = this.#stepsTo(moment).flatMap((step) => step.get(name) ?? []);
    // What is nearer than a whole file does not count.
    const whole = others.findLastIndex((other) => other.whole);
    try {
      await this.#use(others[whole]?.whole ?? name, (store) => store.read(to, at), 'read');
    } catch (error) {
      // Then all of it is in the blocks.
      if (!(error instanceof StoreError && error.number === ENOENT)) throw error;
    }
    // The place of each block that is not in the file. Farther steps replace nearer ones.
    const places = new Map<number, number>();
    for (const { blocks } of others.slice(whole + 1)) {
      for (let block = Math.floor(at / BLOCK); block * BLOCK < at + to.length; block++) {
        const place = blocks.get(block);
        if (place !== undefined) places.set(block, place);
      }
    }
    for (const [block, place, count] of runsOf(places)) {
      const start = Math.max(block * BLOCK, at);
      const end = Math.min((block + count) * BLOCK, at + to.length);
      this.#data!.read(to.subarray(start - at, end - at), place * BLOCK + start - block * BLOCK);
    }
  }

  /** From the present to a moment. */
  #stepsTo(moment: Moment): Step[] {
    return [this.#changes, ...pathBetween(this.#last, moment).map(({ step }) => step)];
  }

  /** Makes one step out of two around a forgotten moment, unless several branches meet there. */
  async #tidy(moment: Moment | null): Promise<void> {
    if (!moment?.isForgotten || moment.readers > 0 || !this.#all.has(moment)) return;
    const { before, step } = moment;
    const after = [...this.#all].filter((other) => other.before === moment);
    const isLast = moment === this.#last;
    if (after.length + Number(isLast) > 1) return;
    this.#all.delete(moment);
    const [next] = after;
    if (isLast) {
      if (before) this.#changes = await this.#join(this.#changes, step);
      else {
        await this.#drop(this.#changes);
        this.#changes = new Map();
      }
      this.#last = before;
    } else if (!next) {
      // The end of a branch.
      await this.#drop(step);
      await this.#tidy(before);
    } else if (!before) {
      await this.#drop(next.step);
      Object.assign(next, { before, step: new Map() });
    } else {
      const isNextNearer = pathBetween(this.#last, moment).includes(next);
      Object.assign(next, { before, step: await (isNextNearer ? this.#join(next.step, step) : this.#join(step, next.step)) });
    }
    if (this.#all.size === 0) this.#forgetAll();
  }

  /** Makes one step out of two. Where both have something, the farther one counts. */
  async #join(near: Step, far: Step): Promise<Step> {
    for (const [name, other] of far) {
      const middle = near.get(name);
      near.set(name, other);
      if (!middle) continue;
      if (middle.whole && !other.whole && other.size > 0) {
        await this.#use(middle.whole, (store) => this.#put(store, other));
        other.whole = middle.whole;
        continue;
      }
      if (middle.whole) await this.#folder.delete(middle.whole);
      for (const [block, place] of middle.blocks) {
        if (other.whole || other.blocks.has(block) || block * BLOCK >= other.size) this.#release([place]);
        else other.blocks.set(block, place);
      }
    }
    return near;
  }

  /** Nobody needs this any more. */
  async #drop(step: Step): Promise<void> {
    for (const { blocks, whole } of step.values()) {
      this.#release(blocks.values());
      if (whole) await this.#folder.delete(whole);
    }
  }

  /** Gives up everything except for the present. This can be in the middle of a write, which cannot wait. */
  #forgetAll(): void {
    const files = this.#others().flatMap(({ whole }) => whole ?? []);
    this.#moments.clear();
    this.#all.clear();
    this.#last = null;
    this.#changes = new Map();
    this.#places = 0;
    this.#free = [];
    this.#growth.drop();
    // What does not work now is done by the next start.
    const drop = async () => {
      for (const name of files) await this.#folder.delete(name);
    };
    drop().catch(() => {});
    try {
      this.#data?.resize(0);
    } catch {}
  }

  #others(): Other[] {
    return [this.#changes, ...Array.from(this.#all, ({ step }) => step)].flatMap((step) => [...step.values()]);
  }

  // --- Going back ---------------------------------------------------------------------------

  /**
   * Makes the files as they are at the other end of a step. Returns the step as seen from there, if
   * this `keeps` what was in the files.
   */
  async #cross(step: Step, { keeps }: { keeps: boolean }): Promise<Step> {
    const names = new Set(await this.#folder.list());
    const result: Step = new Map();
    for (const [name, other] of step) {
      const here: Other = { size: 0, blocks: new Map(), whole: null };
      result.set(name, here);
      if (names.has(name) && (other.whole || other.size === 0)) {
        if (keeps) await this.#putAside(name, here);
        else await this.#folder.delete(name);
      }
      if (other.whole) await this.#folder.rename(other.whole, name);
      else if (other.size > 0) {
        await this.#use(name, (store) => {
          if (keeps) this.#copyBefore(store, here, other);
          this.#put(store, other);
        });
      }
    }
    return result;
  }

  async #putAside(name: string, here: Other): Promise<void> {
    here.whole = this.#newName();
    await this.#folder.rename(name, here.whole);
    here.size = await this.#use(here.whole, (store) => store.size());
  }

  /** Copies what is different at the other end. */
  #copyBefore(store: OpenStore, here: Other, other: Other): void {
    here.size = store.size();
    for (const [block, , count] of runsOf(other.blocks)) {
      this.#copy(store, here.blocks, block * BLOCK, Math.min((block + count) * BLOCK, here.size));
    }
    this.#copy(store, here.blocks, other.size, here.size);
  }

  /** Does the rest of what `setBack` has begun, and removes what is left of earlier moments. */
  async #finish(): Promise<void> {
    const names = await this.#folder.list();
    const plan = names.includes(PLAN) ? await this.#readPlan() : [];
    if (plan.length) this.#data = await this.#folder.open(DATA, 'change');
    for (const { name, size, blocks, whole } of plan) {
      // If this file is gone, it has the right name already.
      if (whole && names.includes(whole)) {
        await this.#folder.delete(name);
        await this.#folder.rename(whole, name);
      }
      if (size === 0) await this.#folder.delete(name);
      else await this.#use(name, (store) => {
        this.#write(store, size, blocks);
        store.flush();
      });
    }
    this.close();
    // First of all this, because it needs the others.
    await this.#folder.delete(PLAN);
    for (const name of names.filter(isOurs)) await this.#folder.delete(name);
  }

  async #writePlan(plan: Plan): Promise<void> {
    const bytes = new TextEncoder().encode(JSON.stringify(plan));
    await this.#use(PLAN, (store) => {
      store.resize(bytes.length);
      store.write(bytes, 0);
      store.flush();
    });
  }

  async #readPlan(): Promise<Plan> {
    let text = '';
    await this.#use(PLAN, (store) => {
      const bytes = new Uint8Array(store.size());
      store.read(bytes, 0);
      text = new TextDecoder().decode(bytes);
    });
    try {
      return JSON.parse(text) as Plan;
    } catch {
      return []; // It is not complete, so nothing has happened yet.
    }
  }

  // --- Blocks -------------------------------------------------------------------------------

  /** Copies the blocks between two positions that a step does not have yet. */
  #copy(store: OpenStore, blocks: Map<number, number>, start: number, end: number): void {
    const last = Math.ceil(end / BLOCK);
    for (let block = Math.floor(start / BLOCK); block < last; block++) {
      let count = 0;
      while (count < MANY && block + count < last && !blocks.has(block + count)) count++;
      if (count === 0) continue;
      const contents = new Uint8Array(count * BLOCK);
      store.read(contents, block * BLOCK);
      let done = 0;
      for (const [place, length] of this.#take(count)) {
        this.#data!.write(contents.subarray(done * BLOCK, (done + length) * BLOCK), place * BLOCK);
        for (let i = 0; i < length; i++) blocks.set(block + done + i, place + i);
        done += length;
      }
      block += count - 1;
    }
  }

  /** Writes what a step has of a store, which then does not have it any more. */
  #put(store: OpenStore, { size, blocks }: Other): void {
    this.#write(store, size, blocks);
    this.#release(blocks.values());
    blocks.clear();
  }

  #write(store: OpenStore, size: number, blocks: Iterable<[block: number, place: number]>): void {
    for (const [block, place, count] of runsOf(blocks)) {
      const length = Math.min(count * BLOCK, size - block * BLOCK);
      if (length <= 0) continue;
      const contents = new Uint8Array(length);
      this.#data!.read(contents, place * BLOCK);
      store.write(contents, block * BLOCK);
    }
    if (store.size() !== size) store.resize(size);
  }

  /** Finds places for so many blocks. Neighbours are written together. */
  #take(count: number): [place: number, length: number][] {
    if (this.#free.length < count) {
      this.#places += count;
      return [[this.#places - count, count]];
    }
    const runs: [place: number, length: number][] = [];
    for (const place of this.#free.splice(-count).sort((a, b) => a - b)) {
      const run = runs.at(-1);
      if (run && run[0] + run[1] === place) run[1]++;
      else runs.push([place, 1]);
    }
    return runs;
  }

  #release(places: Iterable<number>): void {
    const list = this.#later ?? this.#free;
    for (const place of places) list.push(place);
  }

  #newName(): string {
    return `${GONE}${++this.#wholes}`;
  }

  /** Without noting anything. */
  async #use<T>(name: string, act: (store: OpenStore) => T, access: Access = 'change'): Promise<T> {
    const open = this.#open.get(name);
    if (open) return act(open);
    const store = await this.#folder.open(name, access);
    try {
      return act(store);
    } finally {
      store.close();
    }
  }
}

/** Finds blocks that follow each other, in the store as well as in `moments.data`. */
function runsOf(blocks: Iterable<[block: number, place: number]>): [block: number, place: number, count: number][] {
  const runs: [number, number, number][] = [];
  for (const [block, place] of [...blocks].sort(([a], [b]) => a - b)) {
    const last = runs.at(-1);
    if (last && last[0] + last[2] === block && last[1] + last[2] === place && last[2] < MANY) last[2]++;
    else runs.push([block, place, 1]);
  }
  return runs;
}

/** The moments whose steps lead from one moment to another, in this order. */
function pathBetween(from: Moment | null, to: Moment): Moment[] {
  const above = (moment: Moment | null): Moment[] => {
    const list: Moment[] = [];
    for (let at = moment; at; at = at.before) list.push(at);
    return list;
  };
  const [back, forth] = [above(from), above(to)];
  // What both have in common is not on the way.
  while (back.length && back.at(-1) === forth.at(-1)) {
    back.pop();
    forth.pop();
  }
  return [...back, ...forth.reverse()];
}

/** What the files are after all of these steps. */
function merge(steps: Step[]): Plan {
  const all: Step = new Map();
  for (const step of steps) {
    for (const [name, { size, blocks, whole }] of step) {
      const known = all.get(name);
      if (!known || whole) all.set(name, { size, blocks: new Map(blocks), whole });
      else {
        known.size = size;
        for (const [block, place] of blocks) known.blocks.set(block, place);
      }
    }
  }
  return Array.from(all, ([name, { size, blocks, whole }]) => ({ name, size, blocks: [...blocks], whole }));
}
