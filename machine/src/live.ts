// What runs in the containers and what it uses: for `docker top`, for `docker stats`, and for the
// live view in the editor. The kernel has the numbers.

import { failure, type Part } from './containers.ts';
import type { KernelGossamer } from './kernel-gossamer.ts';
import type { Kernel } from './kernel.ts';
import { BROWSER_TIDIES } from './patience.ts';
import { ProcessList, type KernelProcess, type ProcessPicture } from './processes.ts';
import { Refusals, type Asking } from './refusals.ts';
import type { ConnectionInfo, ContainerSpec, LivePicture, ProcessEvent, ProcessInfo, Programs, Space, Usage } from './types.ts';
import { userNames } from './users.ts';

const USAGE_SIZE = 24;

/** The live view gets this much of a command, in bytes. A long one is sent again and again. */
const MAX_COMMAND = 4096;
/** At most this many events are in one answer, and this many connections that have ended. */
const MAX_NEWS = 1000;
/** How much of both to keep for readers that come late. */
const MAX_KEPT = 10_000;
/** After this time without a question, the kernel stops to note what happens. */
const FORGET_AFTER = 15_000;
/** How often to look for the name of a user again that was not in /etc/passwd. */
const LOOK_FOR_USERS = 5000;
/** How often to measure how much can be saved, while somebody follows. */
const MEASURE_SPACE = 10_000;

/** What this needs from the rest of the machine. */
export interface Sources {
  gossamer: KernelGossamer;
  /** Reads something in the memory of a process, by the kernel's number for it. Undefined if there is no such place. */
  readMemory(number: number, address: number, length: number): Uint8Array | undefined;
  /** A file in a container, or null if it does not exist. */
  readFile(container: number, path: string): Uint8Array | null;
  /** How much can be saved, if there is a disk. */
  space?(): Promise<Space>;
  /** What others wait for at the disk. */
  waitsFor(): string | null;
  /** Whether programs of a container wait for memory from the browser. */
  waitsForBrowser(container: number): boolean;
  /** How many programs there can be. */
  room(): Programs;
  /** The containers that wait for room before they start, and what each of them waits for. */
  wantRoom(): ReadonlyMap<string, string>;
  /** How large the memories of a container are together, used or not. */
  reservedOf(container: number): number;
  /** Tells the kernel how much memory programs use now. */
  countMemory(): void;
}

export class Live implements Part {
  readonly #kernel: Kernel;
  readonly #sources: Sources;
  readonly #processes: ProcessList;
  /** The kernel's number for each container, and back. */
  readonly #numbers = new Map<string, number>();
  readonly #ids = new Map<number, string>();
  readonly #refusals = new Refusals(({ container, memory }) => this.#processes.nameOf(container, memory));
  readonly #users = new Map<number, { names: Map<number, string>; readAt: number }>();
  readonly #news = new News<ProcessEvent | ConnectionInfo>();
  /** Runs while somebody follows the live view. */
  #timer: ReturnType<typeof setTimeout> | undefined;
  #space: Space | null = null;
  #measuredAt = -Infinity;
  #isMeasuring = false;
  #spaceVersion = 0;
  #spaceWatched = false;

  constructor(kernel: Kernel, sources: Sources) {
    this.#kernel = kernel;
    this.#sources = sources;
    this.#processes = new ProcessList(kernel, sources.readMemory);
    this.#measureSpace();
  }

  create(number: number, { id }: ContainerSpec): void {
    this.#numbers.set(id, number);
    this.#ids.set(number, id);
  }

  start(number: number): void {
    this.#refusals.forget(number);
  }

  /** Somebody waits for memory, or has waited in vain. */
  noteNoRoom(asking: Asking, isOver: boolean): void {
    const id = this.#ids.get(asking.container);
    if (!isOver) this.#refusals.begin(asking);
    else if (id) this.#refusals.add(asking, id);
  }

  /** There was no room for a container, so nobody has tried to start it. */
  noteNotStarted(id: string): void {
    const container = this.#numbers.get(id);
    if (container !== undefined) this.#refusals.add({ container, what: 'start', memory: 0, asked: 0 }, id);
  }

  remove(number: number, id: string): void {
    this.#refusals.forget(number);
    // The next container can get the same number, and what has happened belongs to this one.
    if (this.#timer) this.#look();
    this.#numbers.delete(id);
    this.#ids.delete(number);
    this.#users.delete(number);
  }

  close(): void {
    clearTimeout(this.#timer);
  }

  /** For a moment of the machine. The kernel's memory has all the rest. */
  save(): [id: string, number: number][] {
    return [...this.#numbers];
  }

  restore(numbers: [id: string, number: number][]): void {
    this.#numbers.clear();
    this.#ids.clear();
    this.#refusals.clear();
    this.#users.clear();
    for (const [id, number] of numbers) {
      this.#numbers.set(id, number);
      this.#ids.set(number, id);
    }
    // The kernel watches if somebody did at that moment, and what it noted then is old.
    this.#watch(this.#timer !== undefined);
    this.#news.skip(1);
  }

  #numberOf(id: string): number {
    const number = this.#numbers.get(id);
    if (number === undefined) throw failure('notFound', `There is no container ${id}`);
    return number;
  }

  // --- For other threads -----------------------------------------------------------------

  readonly methods = {
    /** `docker top`. */
    processes: (id: string): ProcessInfo[] => {
      const processes = this.#processes.of(this.#numberOf(id));
      const listening = this.#ports(id);
      return processes.map(({ container: _, space: __, ...process }) => ({ ...process, listening: listening(process.pid) }));
    },

    /** `docker stats`. */
    usage: (id: string): Usage => {
      this.#sources.countMemory();
      const { cpuTime, memory, threads } = this.#usage(this.#numberOf(id));
      // Nobody counts the disk for each container yet.
      return { cpuTime, disk: { read: 0, written: 0 }, networks: this.#sources.gossamer.traffic(id), memory, threads };
    },

    /** The live view. `after` is the `next` of the last answer. */
    live: (after?: number): LivePicture => {
      this.#follow();
      this.#spaceWatched = true;
      this.#measureSpace();
      this.#sources.countMemory();
      const { time, processes, open } = this.#look();
      const { items, missed } = this.#news.since(after);
      const events = items.filter((item) => 'type' in item);
      const ended = items.filter((item) => 'protocol' in item);
      const connections = [...ended.slice(-MAX_NEWS), ...open];
      const containers = [...this.#numbers].map(([id, number]) => ({ id, number, ...this.#usage(number) })).filter(({ threads }) => threads);
      return {
        time,
        memory: containers.reduce((sum, { memory }) => sum + memory, this.#kernel.memory.buffer.byteLength),
        space: this.#space,
        waitsFor: this.#sources.waitsFor(),
        programs: this.#sources.room(),
        containers: [
          ...containers.map(({ id, number, cpuTime, memory }) => ({
            id,
            cpuTime,
            memory,
            reserved: this.#sources.reservedOf(number),
            ...(this.#sources.waitsForBrowser(number) && { waitsFor: BROWSER_TIDIES }),
          })),
          ...[...this.#sources.wantRoom()].map(([id, waitsFor]) => ({ id, cpuTime: 0, memory: 0, reserved: 0, waitsFor })),
        ],
        refusals: this.#refusals.list(),
        processes: this.#describe(processes),
        connections,
        events: events.slice(-MAX_NEWS),
        missed: missed + Math.max(events.length - MAX_NEWS, 0) + Math.max(ended.length - MAX_NEWS, 0),
        next: this.#news.next,
      };
    },
  };

  /** Changes whenever space is updated or invalidated, so older measurements never overwrite newer ones. */
  get spaceVersion(): number {
    return this.#spaceVersion;
  }

  /** For the next answer. This one does not wait for the disk. */
  #measureSpace(): void {
    const now = performance.now();
    if (!this.#sources.space || this.#isMeasuring || now < this.#measuredAt + MEASURE_SPACE) return;
    const version = this.#spaceVersion;
    this.#measuredAt = now;
    this.#isMeasuring = true;
    // If it fails, the next time can work. The numbers from before are better than none.
    this.#sources.space().then(
      (space) => {
        if (this.#spaceVersion === version) this.#space = space;
      },
      () => {},
    ).finally(() => {
      this.#isMeasuring = false;
      if (this.#spaceVersion !== version) this.#measureSpace();
    });
  }

  /** Somebody has freed or changed disk space, so discard any older reading and measure again if space is watched. */
  invalidateSpace(): void {
    this.#spaceVersion++;
    this.#measuredAt = -Infinity;
    if (this.#spaceWatched) this.#measureSpace();
  }

  /** Somebody has just changed or measured it, and wants to see that now. */
  setSpace(space: Space, ifVersion?: number): void {
    if (ifVersion !== undefined && this.#spaceVersion !== ifVersion) return;
    this.#spaceWatched = true;
    this.#spaceVersion++;
    this.#measuredAt = performance.now();
    this.#space = space;
  }

  // --- Following what happens --------------------------------------------------------------

  /** From now on, the kernel takes note. It stops when nobody asks any more. */
  #follow(): void {
    if (this.#timer) clearTimeout(this.#timer);
    else this.#watch(true);
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      this.#watch(false);
      // Whoever comes back after that has missed something, but nobody knows how much.
      this.#news.skip(1);
    }, FORGET_AFTER);
    // In Node, this must not keep the program running.
    (this.#timer as { unref?: () => void }).unref?.();
  }

  #watch(isOn: boolean): void {
    this.#kernel.host.watch_processes(isOn ? 1 : 0);
    this.#sources.gossamer.connections.watch(isOn);
  }

  /** Takes a picture, and adds to the news what has happened until then. */
  #look(): { time: number; processes: KernelProcess[]; open: ConnectionInfo[] } {
    const { time, processes, events, missed } = this.#processes.look(MAX_COMMAND);
    const { open, ended, missed: missedConnections } = this.#sources.gossamer.connections.read();
    if (missed + missedConnections) this.#news.skip(missed + missedConnections);
    this.#news.add([...this.#withIds(events), ...ended]);
    return { time, processes, open };
  }

  #withIds(events: ProcessPicture['events']): ProcessEvent[] {
    return events.flatMap((event) => {
      const container = this.#ids.get(event.container);
      return container === undefined ? [] : [{ ...event, container }];
    });
  }

  // --- Numbers -------------------------------------------------------------------------------

  #describe(processes: KernelProcess[]): LivePicture['processes'] {
    const ports = new Map([...this.#ids].map(([number, id]) => [number, this.#ports(id)]));
    return processes.flatMap(({ space: _, ...process }) => {
      const container = this.#ids.get(process.container);
      if (container === undefined) return [];
      const listening = ports.get(process.container)!(process.pid);
      return [{ ...process, container, user: this.#userName(process.container, process.uid), listening }];
    });
  }

  /** Finds the ports that a process of this container waits on. */
  #ports(id: string): (pid: number) => ProcessInfo['listening'] {
    const byPid = Map.groupBy(this.#sources.gossamer.ports(id), ({ pid }) => pid);
    return (pid) => (byPid.get(pid) ?? []).map(({ pid: _, ...port }) => port);
  }

  #usage(number: number): { cpuTime: number; memory: number; threads: number } {
    return this.#kernel.with(USAGE_SIZE, (address) => {
      this.#kernel.check(this.#kernel.host.usage(number, address), 'What the container uses');
      const view = this.#kernel.view(address, USAGE_SIZE);
      return {
        cpuTime: Number(view.getBigInt64(0, true)),
        memory: Number(view.getBigUint64(8, true)),
        threads: view.getUint32(20, true),
      };
    });
  }

  /** The name of a user, as the container knows it. */
  #userName(container: number, uid: number): string {
    let known = this.#users.get(container);
    if (!known || (!known.names.has(uid) && performance.now() - known.readAt > LOOK_FOR_USERS)) {
      const file = this.#sources.readFile(container, '/etc/passwd');
      known = { names: userNames(new TextDecoder().decode(file ?? new Uint8Array())), readAt: performance.now() };
      this.#users.set(container, known);
    }
    return known.names.get(uid) ?? (uid === 0 ? 'root' : String(uid));
  }
}

/** What has happened, for several readers that come back now and then. Everything has a number. */
class News<T> {
  #items: T[] = [];
  /** The number of the first item that is still here. */
  #first = 0;

  /** The number that the next item will get. */
  get next(): number {
    return this.#first + this.#items.length;
  }

  add(items: readonly T[]): void {
    const next = this.next + items.length;
    this.#items = [...this.#items, ...items].slice(-MAX_KEPT);
    this.#first = next - this.#items.length;
  }

  /** Something has happened that nobody knows, so what was before that is not worth much either. */
  skip(count: number): void {
    this.#first = this.next + count;
    this.#items = [];
  }

  /** The items from this number on, and how many of them are gone. A new reader gets none. */
  since(number = this.next): { items: T[]; missed: number } {
    const from = number - this.#first;
    return { items: this.#items.slice(Math.max(from, 0)), missed: Math.max(-from, 0) };
  }
}
