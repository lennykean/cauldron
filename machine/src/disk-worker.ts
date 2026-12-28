// The disk worker: the only thread that opens the files of images, containers and
// volumes. kernel/babayaga/src/storage.rs decides what to do, and this does it.
//
// Most of the time it sleeps inside the kernel, where threads can wake it without
// a detour through JavaScript. It comes back for messages, and whenever it has to
// wait for the browser. See `#run`.

import { host as imageHost } from '#images-host';
import { platform } from '#platform';
import { openFolder } from '#stores';
import type { Directory } from './disk.ts';
import type { Folder, Stores } from './images/host.ts';
import { commonImports, createSharedMemory, EAGAIN, EBUSY, Kernel, KernelError } from './kernel.ts';
import { patiently, troubleOf } from './patience.ts';
import { nextTurn } from './next-turn.ts';
import { serve, tell } from './rpc.ts';
import { copyStores, type InTurn, markRemoved, tidy } from './store-copy.ts';
import { combineStoreErrors, DiskStores } from './disk-stores.ts';
import { DiskGenerationGuard, type DiskStamp, type DiskStampCheck } from './disk-generation.ts';
import { SealedStores } from './sealed-stores.ts';
import { goesBack, type Look, StoreHistory, type StoreSize } from './store-history.ts';
import { EIO, ENOENT, ENOSPC, type OpenStore, type Room, StoreError } from './stores.ts';
import { FilesInUse, readSize } from './disk-size.ts';
import { setLeft, type SharedRoom, takenSince } from './shared-room.ts';
import { type Deletion, type Loss, type Rescued, RuntimeError, type Space } from './types.ts';

/** Addresses from `prepare_disk`. */
export interface DiskAddresses {
  thread: number;
  stack: number;
  messages: number;
  bell: number;
}

/** What the kernel thread sends first. */
export interface DiskStart extends DiskAddresses {
  module: WebAssembly.Module;
  memory: WebAssembly.Memory;
  /** For the clock. */
  started: number;
  folder: Folder;
  room: SharedRoom;
}

/** What the kernel asks for: `Request` in storage.rs. */
const PREPARE = 0;
const OPEN = 1;
const READ = 2;
const WRITE = 3;
const RESIZE = 4;
const FLUSH = 5;
const CLOSE = 6;
const EXPLAIN = 7;
const DELETE = 8;

/** What the kernel counts free space in. */
const BLOCK = 4096;

/** A store that has lost this many bytes is opened again. */
const WORTH_RENEWING = 16 << 20;
/** How often this looks whether a full disk has room again, in milliseconds. */
const LOOK_AGAIN = 5000;
/** So long, in milliseconds, a flush is tried again before the disk counts as full. Nobody else can use the disk then. */
const INSIST = 1000;

/** The size of `Report` in storage.rs, and how much room the names of files have. */
const REPORT = 64;
const NAMES = 64 * 1024;
const LOSSES: Record<string, Loss> = { i: 'incomplete', m: 'missing', u: 'uncertain' };

/** The kinds of access, as the kernel counts them. */
const ACCESS = ['read', 'change'] as const;

/** All stores, and what the page takes with everything else. */
export interface Sizes {
  /** Those of open containers and volumes without the free places in them. */
  sizes: [name: string, size: number][];
  /** As in `Space`. */
  used: number;
  onDisk: number;
  space: Space;
}

/** A failed measurement still gives readers the last known usage. */
interface Measurement {
  space: Space;
  error?: unknown;
}

/** Its text is next to the stores. */
const SIZE = 'disk';
const IN_USE = 'used';
/** How long after the last time to measure again while programs write, even if nobody asks. Images may have gone without a word. */
const MEASURE = 30_000;
const NO_STORES: Pick<Room, 'stores'> = { stores: [] };
/** The kernel counts in these, with 32 bits. */
const MAX_BLOCKS = 2 ** 32 - 1;
const toBlocks = (bytes: number): number => Math.min(MAX_BLOCKS, Math.max(0, Math.ceil(bytes / BLOCK)));

class DiskWorker {
  readonly #kernel: Kernel;
  readonly #folder: StoreHistory;
  readonly #guard: DiskGenerationGuard;
  readonly #checkpointStores: Stores;
  readonly #sealed: SealedStores;
  #addresses: DiskAddresses;
  /** The open stores, by the kernel's numbers. */
  readonly #stores = new DiskStores();
  /** The names of those that have the files of an open container or volume. The kernel counts what is in use there. */
  readonly #files = new Map<number, string>();
  /** Those that became much shorter. See `renew` in stores.ts. */
  readonly #shorter = new Set<OpenStore>();
  /** Removed containers whose last open file has closed and whose stores can now be deleted. */
  readonly #toDelete = new Set<string>();
  /** Failed deferred deletions waiting for `#deleteTimer` to try again. */
  readonly #retryDelete = new Set<string>();
  /** Containers whose removal was decided (`.removed` written) but `.json` deletion failed while still open. */
  readonly #toDeleteJson = new Set<string>();
  readonly #retryJson = new Set<string>();
  #deleteTimer: ReturnType<typeof setTimeout> | undefined;
  /** The disk has refused something. `space` finds out when that is over. */
  #isDiskFull = false;
  /** The browser has deleted all files, see types.ts. */
  #deletion: Deletion | null = null;
  /** What `remember` has stored, because these files are not open when the browser deletes them. */
  readonly #texts = new Map<string, string>();
  /** How often the disk has refused something. */
  #refusals = 0;
  #isReleasing = false;
  readonly #room: SharedRoom;
  /** When the last measurement was over. */
  #measuredAt = 0;
  #measuring: Promise<Measurement> | null = null;
  #nextMeasuring: Promise<Measurement> | null = null;
  /** Changes when all stores become others, as when the machine goes back. */
  #change = 0;
  /** The stores that were deleted since somebody has begun to go through all files. */
  readonly #deleted = new Set<string>();
  /** Somebody may be writing the reserve. */
  #reserving: Promise<unknown> = Promise.resolve();
  /** What was measured last. */
  #space: Space | null = null;
  /** The last measured capacity, also when a chosen limit was smaller. */
  #hostSize = 0;
  #settingSize: Promise<unknown> = Promise.resolve();
  #inUse = new FilesInUse(null);
  /** Null follows the room on the host. */
  #size: number | null = null;
  #sizes: Omit<Sizes, 'space'> | undefined;
  #looking: ReturnType<typeof setTimeout> | undefined;
  /** Stores that the browser is opening. */
  readonly #opening = new Map<string, { access: (typeof ACCESS)[number]; promise: Promise<void> }>();
  /** Why the last request failed, in words. */
  #problem: Error | null = null;

  /** How many messages have arrived. */
  #received = 0;
  #arrival = Promise.withResolvers<void>();
  /** How many of them have no answer yet. */
  #unanswered = 0;
  /** Things that take several steps happen one after the other. */
  #last: Promise<unknown> = Promise.resolve();
  /** The kernel has to wait with what it wants. */
  #isBusy = false;
  /** Ends the time when everything stands still. `isOther` says that the kernel has another memory now. */
  #goOn: (isOther: boolean, reportError: boolean) => Promise<void> = () => Promise.resolve();
  /** Those who read how the stores were at a moment. */
  readonly #looks = new Map<number, Look>();
  #nextLook = 1;
  /** Ends all copies that are not finished. See `#endCopies`. */
  #copying = new AbortController();
  /** The stores that came from another machine, and the last one of them. */
  readonly #taken: string[] = [];
  #taking: OpenStore | null = null;

  static async start(start: DiskStart): Promise<DiskWorker> {
    const sealed = await SealedStores.open(await openFolder(start.folder));
    const guard = await DiskGenerationGuard.open(sealed);
    try {
      const folder = await StoreHistory.open(guard, start.room);
      await tidy(folder);
      const shared = await patiently(createSharedMemory, platform.freeMemories);
      const worker = new DiskWorker(start, folder, guard, sealed, shared);
      worker.#size = readSize(await worker.#recall(SIZE));
      worker.#inUse = new FilesInUse(await worker.#recall(IN_USE));
      // Programs must not write before the kernel knows how much they may. On a full disk, `space` tries again.
      await worker.#measure().catch(() => {});
      return worker;
    } catch (error) {
      guard.close();
      throw error;
    }
  }

  private constructor(
    start: DiskStart,
    folder: StoreHistory,
    guard: DiskGenerationGuard,
    sealed: SealedStores,
    shared: WebAssembly.Memory,
  ) {
    const { module, memory, started, thread, stack } = start;
    this.#addresses = start;
    this.#room = start.room;
    this.#folder = folder;
    this.#guard = guard;
    this.#checkpointStores = imageHost.openStores(start.folder);
    this.#sealed = sealed;
    this.#kernel = new Kernel(module, { kernel: memory, program: memory, shared }, {
      ...commonImports(memory, started, {
        panic: (text) => tell(platform.parent, 'panic', text),
        log: (text) => tell(platform.parent, 'log', text),
      }),
      disk: (what, number, position, address, length) => this.#request(what, number, position, address, length),
    });
    // From here on, it has a stack of its own.
    this.#kernel.host.attach(thread, 0, stack);
  }

  // --- For the kernel ------------------------------------------------------------------

  #request(what: number, number: number, position: number, address: number, length: number): number {
    try {
      switch (what) {
        case READ:
          return this.#store(number).read(this.#kernel.bytes(address, length), position);
        case WRITE:
          this.#write(this.#store(number), this.#kernel.bytes(address, length), position);
          this.#settle();
          return length;
        case FLUSH:
          this.#flush(this.#store(number));
          return 0;
        case RESIZE:
          return this.#resize(number, position);
        case PREPARE:
          return this.#prepare(this.#kernel.text(address, length), ACCESS[position]);
        case OPEN:
          return this.#open(number, this.#kernel.text(address, length), ACCESS[position]);
        case CLOSE:
          try {
            this.#stores.close(number);
          } finally {
            this.#files.delete(number);
          }
          return 0;
        case EXPLAIN:
          this.#problem = new RuntimeError('damaged', this.#kernel.text(address, length));
          return 0;
        case DELETE:
          this.#toDelete.add(this.#kernel.text(address, length));
          this.#kernel.disk.come_back();
          return 0;
        default:
          throw new Error(`The disk cannot do ${what}`);
      }
    } catch (error) {
      this.#problem = error as Error;
      return -(error instanceof StoreError ? error.number : EIO);
    }
  }

  /**
   * The kernel only writes where a store has room already. If the browser refuses that, the disk itself is full. Then no
   * store grows any more, so programs hear of it at once, and the reserve is for what they have already written.
   */
  #write(store: OpenStore, bytes: Uint8Array, at: number): void {
    try {
      store.write(bytes, at);
    } catch (error) {
      if (error instanceof StoreError && error.number === ENOSPC && !error.isOnlyHere) this.#tellFull();
      throw error;
    }
  }

  /**
   * A Mac also says at this point that the disk is full, even with tens of MB left, and mostly it works some tenths of a
   * second later. So this insists for a moment, unless it is known that the disk is full. The browser does not say why a
   * flush failed, but a store that is open has no other reason that we know of. What was written stays, so the program
   * that waits for it can try again, see `flush` in wci-disk.
   */
  #flush(store: OpenStore): void {
    // The browser would say yes.
    if (this.#isGone) throw new StoreError(EIO, 'The browser has deleted everything that was in Cauldron');
    const end = performance.now() + (this.#isDiskFull ? 0 : INSIST);
    for (;;) {
      try {
        return store.flush();
      } catch (error) {
        store.size(); // Fails if the store is not open any more. Then room does not help.
        if (performance.now() >= end) {
          this.#tellFull();
          throw new StoreError(ENOSPC, (error as Error).message);
        }
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
      }
    }
  }

  #tellFull(): void {
    this.#isDiskFull = true;
    this.#refusals++;
    if (this.#isReleasing) return;
    this.#isReleasing = true;
    // Both in one turn, so that nobody takes the room for a new reserve before it has helped.
    this.#inTurn(async () => {
      await this.#reserving.catch(() => {});
      await this.#folder.releaseReserve();
      await this.#callWhenOpen('The disk', () => this.#kernel.disk.write_out());
    }).catch(() => {}).finally(() => {
      this.#isReleasing = false;
      this.#lookAgain();
    });
  }

  async #measure(): Promise<Space> {
    return (await this.#refresh()).space;
  }

  /**
   * Goes through all files of the page. That can take seconds, so it happens beside the queue, where containers wait that
   * somebody creates or removes. Only one goes on at any time. Whoever asks in the meantime wants to see what has changed
   * since then, so one more follows, for all of them together.
   */
  #refresh(): Promise<Measurement> {
    if (this.#measuring) {
      return (this.#nextMeasuring ??= this.#measuring.catch(() => {}).then(() => {
        this.#nextMeasuring = null;
        return this.#refresh();
      }));
    }
    return (this.#measuring = this.#lookAtAll().finally(() => {
      this.#measuring = null;
      this.#measuredAt = performance.now();
      // `#run` can sleep in the kernel again.
      if (!this.#isBusy) this.#ring();
    }));
  }

  async #lookAtAll(): Promise<Measurement> {
    try {
      for (;;) {
        const [refusals, change] = [this.#refusals, this.#change];
        this.#deleted.clear();
        const room = await this.#folder.space();
        if (room.isDeleted) return { space: this.#tellDeleted(room) };
        // The reserve comes first. Only when it is whole, stores may grow again.
        const hasReserve = await this.#keepReserve(room.free);
        // If the disk has refused something in the meantime, these numbers are too old to say that it is not full.
        const isFull = () => !hasReserve || room.isDiskFull || this.#refusals !== refusals;
        if (isFull() && (await this.#probe())?.isDeleted) return { space: this.#tellDeleted(room) };
        const space = await this.#inTurn(async () => {
          if (this.#change !== change) return null; // These numbers are about other files.
          this.#isDiskFull = isFull();
          return this.#share({ ...room, isDiskFull: this.#isDiskFull });
        });
        if (space) {
          this.#space = space;
          return { space };
        }
      }
    } catch (error) {
      if (!this.#space) throw error;
      const change = this.#change;
      const probe = await this.#probe();
      if (probe?.isDeleted) return { space: this.#tellDeleted(), error };
      // If the browser cannot write its own list of sites, it forgets for a while that ours has files. Those that are open
      // go on, and the others are back when the disk has room. See "Space" in docs/machine.md.
      return this.#inTurn(async () => {
        if (!this.#space) throw error;
        this.#isDiskFull = true;
        this.#lookAgain();
        // The limit may have changed. Count the other stores from the probe, since
        // programs can write between two reads of the kernel's counters. If the
        // probe failed too, reserve the whole disk until the next measurement.
        const size = this.#size ?? this.#hostSize;
        const others = probe && this.#change === change ? this.#others(probe, new Set(this.#files.values())) : size;
        this.#kernel.disk.set_space(toBlocks(size), toBlocks(others), 0);
        takenSince(this.#room);
        setLeft(this.#room, 0);
        this.#space = { ...this.#space, size, configured: this.#size !== null, free: 0, isDiskFull: true };
        return { space: this.#space, error };
      });
    }
  }

  /** While somebody waits for the room of the reserve, there is none. */
  async #keepReserve(free: number): Promise<boolean> {
    if (this.#isReleasing) return false;
    const result = this.#folder.keepReserve(free, this.#isDiskFull);
    this.#reserving = result;
    return result;
  }

  /** Files that are deleted while somebody measures look like a full disk. */
  async #probe(): Promise<Room | null> {
    try {
      return await this.#folder.space();
    } catch {
      return null;
    }
  }

  /** Containers go on with what they have open, and get errors from `fsync`. Nothing can bring the rest back. */
  #tellDeleted({ stores } = NO_STORES): Space {
    this.#sizes ??= { sizes: stores, used: 0, onDisk: 0 };
    if (!this.#isGone) this.#deletion = { at: Date.now(), saved: null };
    this.#isDiskFull = false;
    // If it happened while somebody was measuring, the last numbers say that nothing is left.
    const { size, used } = this.#space!;
    return (this.#space = { ...this.#space!, free: Math.max(0, size - used), isKept: false, isDiskFull: false, deletion: this.#deletion });
  }

  /** The files are deleted, and nothing is saved again. */
  get #isGone(): boolean {
    return this.#deletion?.saved === null;
  }

  /** Writes what is open to new files, with everything that belongs to it. The kernel waits. */
  async #saveAgain(): Promise<void> {
    if (!this.#isGone) return;
    const stores = await this.#folder.saveAgain!();
    this.#change++;
    const saved = stores.flatMap((name) => /^((?:volume|container)-.+)\.index$/.exec(name)?.[1] ?? []);
    this.#deletion = { ...this.#deletion!, saved: saved.filter(goesBack) };
    for (const name of [SIZE, ...saved]) if (this.#texts.has(name)) await this.#remember(name, this.#texts.get(name)!);
    // What programs have written since the last flush is only in the kernel.
    await this.#callWhenOpen('The disk', () => this.#kernel.disk.sync());
  }

  /** Open files count in the kernel, and in all others, only what is in use counts. */
  #others({ used, reserve, stores }: Room, open: Pick<ReadonlySet<string>, 'has'>): number {
    const uncounted = stores.reduce((sum, [name, size]) => sum + (open.has(name) || this.#deleted.has(name) ? size : this.#inUse.freeIn(name, size)), 0);
    return Math.max(0, used - reserve - uncounted);
  }

  /**
   * Tells the kernel how large the disk is and what is on it, so that programs get their answer from there. Files have
   * changed since somebody has gone through them. That is no problem: the kernel counts the open ones itself.
   */
  async #share(sample: Room): Promise<Space> {
    const { used: onDisk, stores, free: room, isKept, isDiskFull, place } = sample;
    const { disk } = this.#kernel;
    const open = new Map(Array.from(this.#files, ([number, name]) => [name, this.#store(number).size()]));
    await this.#noteFiles(new Set([...stores.map(([name]) => name), ...open.keys()]));
    const others = this.#others(sample, open);
    // The kernel counts open files. Give it the new total of everything else before reading its count.
    const available = Math.max(0, room);
    const capacity = (used: number) => Math.min(MAX_BLOCKS * BLOCK, used + available);
    const share = (size: number) => disk.set_space(toBlocks(size), toBlocks(others), toBlocks(isDiskFull ? 0 : available));
    const provisional = this.#size ?? capacity(disk.used_space() * BLOCK);
    share(provisional);
    const used = disk.used_space() * BLOCK;
    this.#hostSize = capacity(used);
    const size = this.#size ?? this.#hostSize;
    if (size !== provisional) share(size);
    const things = stores.filter(([name]) => ![`${SIZE}.json`, `${IN_USE}.json`].includes(name) && (open.has(name) || !this.#deleted.has(name)));
    const inUse = (name: string, size: number) => size - this.#inUse.freeIn(name, size);
    this.#sizes = { sizes: things.map(([name, size]) => [name, inUse(name, open.get(name) ?? size)]), used, onDisk };
    const most = !isDiskFull && Number.isFinite(room) ? this.#hostSize : null;
    const free = isDiskFull ? 0 : Math.max(0, Math.min(size - used, available));
    // These sizes have it already.
    takenSince(this.#room);
    setLeft(this.#room, free);
    return { size, configured: this.#size !== null, used, free, onDisk, most, raisedFrom: null, isKept, isDiskFull, deletion: this.#deletion, place };
  }

  /** `names` are all stores that are there. */
  async #noteFiles(names: ReadonlySet<string>): Promise<void> {
    let isWorthIt = false;
    for (const [number, name] of this.#files) {
      const blocks = this.#kernel.disk.used_blocks(number);
      if (blocks >= 0) isWorthIt = this.#inUse.note(name, this.#store(number).size(), blocks * BLOCK) || isWorthIt;
    }
    this.#inUse.keepOnly(names);
    // Without it, more counts than there is, until somebody opens these files.
    if (isWorthIt) await this.#remember(IN_USE, `${this.#inUse}`).catch(() => {});
  }

  /** Pulls and builds write to the same disk, but not through the kernel. So both sides hear of each other with every write. */
  #settle(): void {
    if (!this.#space) return;
    const { disk } = this.#kernel;
    disk.add_others(takenSince(this.#room));
    const { size, most, isDiskFull } = this.#space;
    setLeft(this.#room, isDiskFull ? 0 : Math.max(0, Math.min(size, most ?? Infinity) - disk.used_space() * BLOCK));
    if (this.#measuring || performance.now() < this.#measuredAt + MEASURE) return;
    disk.come_back();
    this.#measure().catch(() => {});
  }

  /** If the browser forgets the files for a while, as in `#lookAtAll`, the last numbers are better than none. */
  async #count(): Promise<Sizes> {
    const space = await this.#measure();
    if (!this.#sizes) throw new StoreError(EIO, 'The browser does not say how large its files are');
    return { ...this.#sizes, space };
  }

  /** Until there is room again. Nobody else may be asking. */
  #lookAgain(): void {
    clearTimeout(this.#looking);
    this.#looking = setTimeout(() => {
      this.#looking = undefined;
      this.methods.space().catch(() => {}).finally(() => {
        if (this.#isDiskFull || !this.#space) this.#lookAgain();
      });
    }, LOOK_AGAIN);
  }

  /** Returns 1 if there is something to do that takes a moment. Then the kernel comes back soon. */
  #resize(number: number, size: number): number {
    const store = this.#store(number);
    const before = store.size();
    if (this.#isDiskFull && size > before) throw new StoreError(ENOSPC, 'The disk is full');
    store.resize(size);
    if (!store.renew || before - size < WORTH_RENEWING) return 0;
    this.#shorter.add(store);
    return 1;
  }

  /** Lets the browser count the room again that became free. */
  #renew(): Promise<void> {
    return this.#alone(async () => {
      const open = new Set(this.#stores.values());
      const shorter = [...this.#shorter].filter((store) => open.has(store));
      this.#shorter.clear();
      const later: OpenStore[] = [];
      for (const store of shorter) {
        try {
          await store.renew!();
        } catch {
          // Throws if the store cannot be used any more. Then nothing can go on.
          store.size();
          later.push(store);
        }
      }
      if (later.length === 0) return;
      setTimeout(() => {
        for (const store of later) this.#shorter.add(store);
        this.#ring();
      }, LOOK_AGAIN);
    });
  }

  #store(number: number): OpenStore {
    return this.#stores.get(number);
  }

  /** Begins to open a store. Until that is done, the kernel has to ask again. */
  #prepare(name: string, access: (typeof ACCESS)[number]): number {
    if (this.#stores.isPrepared(name, access)) return 0;
    const inFlight = this.#opening.get(name);
    if (inFlight) {
      if (inFlight.access !== access) {
        throw new Error(`${name} is already opening for ${inFlight.access}, not ${access}`);
      }
      return -EAGAIN;
    }
    const store = this.#folder.open(name, access);
    if (!(store instanceof Promise)) {
      this.#stores.markPrepared(name, access, store);
      return 0;
    }
    this.#opening.set(name, {
      access,
      promise: store.then((opened) => void this.#stores.markPrepared(name, access, opened)),
    });
    return -EAGAIN;
  }

  #open(number: number, name: string, access: (typeof ACCESS)[number]): number {
    const size = this.#stores.open(number, name, access);
    if (/^(?:container|volume)-.*\.data$/.test(name)) {
      this.#files.set(number, name);
      // The kernel takes the whole length from the others now, and counts what is in use by itself.
      this.#kernel.disk.add_others(toBlocks(this.#inUse.freeIn(name, size)));
    }
    return size;
  }

  // --- For the kernel thread --------------------------------------------------------------

  readonly methods = {
    /** `id` and `image` are without `sha256:`. */
    openContainer: (id: string, image: string, inMemory: boolean) =>
      this.#call(`The container ${id}`, () =>
        this.#kernel.withBytes(id + image, (address) =>
          this.#kernel.disk.open_container(address, id.length, image.length, Number(inMemory)))),
    openVolume: (name: string) => {
      const stays = Number(!goesBack(`volume-${name}`));
      return this.#call(`The volume ${name}`, () =>
        this.#kernel.withBytes(name, (address, length) => this.#kernel.disk.open_volume(address, length, stays)));
    },
    openImage: (id: string) =>
      this.#call(`The image ${id}`, () =>
        this.#kernel.withBytes(id, (address, length) => this.#kernel.disk.open_image(address, length))),
    fill: (to: Directory, from: Directory) =>
      this.#call('The volume', () => this.#kernel.disk.fill(to.files, to.node, from.files, from.node)),
    delete: (name: string) => this.#delete(name),
    copy: (from: string, to: string, replaces: boolean) => this.#copy(from, to, replaces),
    /** Makes a damaged volume or container usable again, with what can still be read of it. This changes it. */
    rescue: async (name: string, image: string): Promise<Rescued> => {
      let report = new BigInt64Array();
      let names = '';
      await this.#call(name, () => this.#kernel.with(REPORT + NAMES, (address) => {
        const result = this.#kernel.withBytes(name + image, (text) =>
          this.#kernel.disk.rescue(text, name.length, image.length, address, address + REPORT, NAMES));
        report = new BigInt64Array(this.#kernel.memory.buffer, address, REPORT / 8).slice();
        names = this.#kernel.text(address + REPORT, Math.max(result, 0));
        return result;
      }));
      const lines = names.split('\0').slice(0, -1);
      const [until, newest, isComplete, files, nameless, incomplete, missing, uncertain] = Array.from(report, Number);
      return {
        until: until / 1e6,
        newest: newest / 1e6,
        isComplete: isComplete === 1,
        files,
        nameless,
        incomplete,
        missing,
        uncertain,
        names: lines.filter((line) => line[0] !== 'g').map((line) => ({ loss: LOSSES[line[0]], path: line.slice(1) })),
        gaps: lines.filter((line) => line[0] === 'g').map((line) => {
          const [from, to, files] = line.slice(1).split(' ').map(Number);
          return { from, to, files };
        }),
      };
    },
    /** The names of all volumes, as they are in the names of their stores. */
    volumes: () => this.#inTurn(async () =>
      (await this.#folder.list()).flatMap((name) => /^volume-(.+)\.index$/.exec(name)?.[1] ?? [])),
    /** The real lengths of all stores, and what the page takes. Both are from the same moment, so they fit together. */
    sizes: () => this.#count(),
    /** How much can be saved. From then on, programs get the same answer. */
    space: () => this.#measure(),
    /** After the browser has deleted all files: see `Deletion` in types.ts. */
    saveAgain: async (): Promise<Space> => {
      // It may have happened since somebody has looked.
      await this.methods.space();
      await this.#alone(() => this.#saveAgain());
      return this.methods.space();
    },
    /** Changes the size of the disk, if not more is in use. No data moves, so this is over at once. */
    setSize: (size: number | null): Promise<Space> => {
      // Each caller must see its own change. Measurements use the disk queue themselves,
      // so only other size changes wait for both of them.
      const result = this.#settingSize.then(async () => {
        const before = await this.#refresh();
        if (size !== null) {
          // A cached count can miss writes since the last successful measurement.
          if ('error' in before) throw before.error;
          if (size < before.space.used) return before.space;
        }
        await this.#inTurn(async () => {
          if (size === null) {
            await this.#folder.delete(`${SIZE}.json`);
            this.#texts.delete(SIZE);
          } else {
            await this.#remember(SIZE, JSON.stringify({ size, configured: true }));
          }
          this.#size = size;
        });
        return this.#measure();
      });
      this.#settingSize = result.catch(() => {});
      return result;
    },
    /** Keeps a text next to the stores of a container, and finds it again. */
    remember: (name: string, text: string) => this.#inTurn(() => this.#remember(name, text)),
    recall: (name: string) => this.#inTurn(() => this.#recall(name)),
    /** Encrypts one of Cauldron's own volumes, or no longer without a key. Programs can go on using it. */
    seal: (name: string, key: Uint8Array | null) => this.#alone(async () => {
      await this.#callWhenOpen('The disk', () => this.#kernel.disk.sync());
      await this.#sealed.seal(name, key);
    }),
    sync: () => this.#call('The disk', () => this.#kernel.disk.sync()),
    writeOut: () => this.#call('The disk', () => this.#kernel.disk.write_out()),
    /** The end. A browser only lets go of the files some time after a worker was stopped. */
    /** It only sleeps in the kernel while it owes nobody an answer, so this one never comes. */
    stayAwake: () => new Promise<never>(() => {}),

    close: async () => {
      await this.#inTurn(async () => this.#endCopies());
      await this.methods.sync();
      this.#closeAll();
      for (const name of this.#retryDelete) this.#toDelete.add(name);
      this.#retryDelete.clear();
      for (const name of this.#retryJson) this.#toDeleteJson.add(name);
      this.#retryJson.clear();
      await this.#deleteDeferred();
      clearTimeout(this.#deleteTimer);
      this.#deleteTimer = undefined;
      this.#retryDelete.clear();
      this.#retryJson.clear();
      this.#change++;
      this.#folder.close();
      this.#guard.close();
    },

    // Suspend & Resume durable disk checkpoints.

    beginCheckpoint: (generation: number): Promise<DiskStamp> => this.#standStill(async () => {
      await this.#callWhenOpen('The disk', () => this.#kernel.disk.sync());
      if (this.#isGone) throw new Error('Checkpoint storage is unavailable');
      return this.#guard.captureSnapshot(this.#checkpointStores, generation, this.#room);
    }),
    verifyStamp: (expected: DiskStamp): Promise<DiskStampCheck> =>
      this.#alone(() => this.#guard.verifyStamp(expected, this.#checkpointStores)),
    prepareRestore: (expected: DiskStamp): Promise<void> => this.#standStill(async () => {
      await this.#callWhenOpen('The disk', () => this.#kernel.disk.sync_staying());
      const check = await this.#guard.verifyStamp(expected, this.#checkpointStores);
      if (!check.ok) throw new Error(check.reason);
      this.#endCopies();
      this.#closeAll();
      this.#toDelete.clear();
      this.#retryDelete.clear();
      this.#toDeleteJson.clear();
      this.#retryJson.clear();
      clearTimeout(this.#deleteTimer);
      this.#deleteTimer = undefined;
      this.#change++;
      this.#inUse = new FilesInUse(null);
    }),

    // Moments of the machine. See "Disk" in docs/saving.md.

    beginMoment: () => this.#standStill(() => this.#folder.begin()),
    /** Fails before anything has changed if there was no room to keep this moment. */
    setBack: (moment: number) => this.#standStill(async () => {
      this.#folder.check(moment);
      await this.#callWhenOpen('The disk', () => this.#kernel.disk.sync_staying());
      this.#endCopies();
      this.#closeAll();
      this.#toDelete.clear();
      this.#retryDelete.clear();
      this.#toDeleteJson.clear();
      this.#retryJson.clear();
      clearTimeout(this.#deleteTimer);
      this.#deleteTimer = undefined;
      try {
        await this.#folder.setBack(moment);
        this.#change++;
        this.#inUse = new FilesInUse(null);
      } catch (error) {
        // Now the files are neither here nor there. The next start does the rest.
        tell(platform.parent, 'panic', `The disk could not go back. ${(error as Error).stack ?? error}`);
        throw error;
      }
    }, 'rewind'),
    /** After one of these two. `messages` is how many the kernel's memory has counted, with this one. */
    goOn: (messages: number, addresses?: DiskAddresses, awaitReopen = false): Promise<void> | void => {
      this.#received = messages;
      if (addresses) this.#move(addresses);
      const done = this.#goOn(addresses !== undefined, awaitReopen);
      return awaitReopen ? done : undefined;
    },
    forgetMoment: (moment: number) => this.#alone(() => this.#folder.forget(moment)),
    /** How the stores were at a moment, for `readAt`. */
    look: (moment: number) => this.#inTurn(async (): Promise<{ look: number; stores: StoreSize[] }> => {
      const look = await this.#folder.look(moment);
      this.#looks.set(this.#nextLook, look);
      return { look: this.#nextLook++, stores: look.stores };
    }),
    readAt: (look: number, name: string, at: number, length: number) => this.#inTurn(async () => {
      const bytes = new Uint8Array(length);
      await this.#looks.get(look)!.read(name, bytes, at);
      return bytes;
    }),
    closeLook: (number: number) => this.#alone(async () => {
      const look = this.#looks.get(number);
      this.#looks.delete(number);
      await look?.close();
    }),

    // The stores of another machine, for a folder that has none yet.

    beginToTake: () => this.#inTurn(async () => {
      if ((await this.#folder.list()).some(goesBack)) throw new Error('There are containers or volumes already');
    }),
    take: (name: string, piece: Uint8Array, at: number) => this.#inTurn(async () => {
      if (this.#taken.at(-1) !== name) {
        this.#endStore();
        this.#taken.push(name);
        this.#taking = await this.#folder.open(name, 'change');
      }
      this.#taking!.write(piece, at);
    }),
    endToTake: () => this.#standStill(async () => {
      this.#change++;
      this.#inUse = new FilesInUse(null);
      this.#endStore();
      this.#taken.length = 0;
      this.#closeAll();
    }),
    /** Something was wrong with them. */
    takeNothing: () => this.#inTurn(async () => {
      this.#endStore();
      for (const name of this.#taken.splice(0)) await this.#folder.delete(name);
    }),
  };

  #endStore(): void {
    this.#taking?.flush();
    this.#taking?.close();
    this.#taking = null;
  }

  #call(what: string, act: () => number): Promise<number> {
    return this.#inTurn(() => this.#callWhenOpen(what, act));
  }

  /**
   * Calls a function of the kernel. If that needs stores that are not open yet, this opens
   * them, and calls it again.
   */
  async #callWhenOpen(what: string, act: () => number): Promise<number> {
    let operationError: unknown;
    let hasOperationError = false;
    try {
      for (;;) {
        this.#problem = null;
        const result = act();
        if (result >= 0) return result;
        if (result !== -EAGAIN || this.#opening.size === 0) throw this.#problem ?? new KernelError(-result, what);
        const opened = await Promise.allSettled([...this.#opening.values()].map((entry) => entry.promise));
        this.#opening.clear();
        for (const { reason } of opened.filter((result) => result.status === 'rejected')) throw reason;
      }
    } catch (error) {
      operationError = error;
      hasOperationError = true;
      throw error;
    } finally {
      try {
        // After an error, there can be stores that the kernel did not take.
        this.#stores.discardPrepared();
      } catch (cleanupError) {
        if (hasOperationError) throw combineStoreErrors(operationError, cleanupError);
        throw cleanupError;
      }
    }
  }

  #inTurn<T>(act: () => Promise<T>): Promise<T> {
    const result = this.#last.then(act);
    this.#last = result.catch(() => {});
    return result;
  }

  /** The same, but the kernel cannot write anything until it is done. */
  #alone<T>(act: () => Promise<T>): Promise<T> {
    return this.#inTurn(async () => {
      this.#isBusy = true;
      try {
        return await act();
      } finally {
        this.#isBusy = false;
        this.#ring();
      }
    });
  }

  /** Does something. When this resolves, this worker does not touch the kernel's memory until `goOn`. */
  #standStill<T>(act: () => Promise<T>, action?: 'rewind'): Promise<T> {
    const done = Promise.withResolvers<T>();
    this.#alone(async () => {
      const over = Promise.withResolvers<{ isOther: boolean; reportError: boolean }>();
      const reopened = Promise.withResolvers<void>();
      this.#goOn = (isOther, reportError) => {
        over.resolve({ isOther, reportError });
        return reopened.promise;
      };
      try {
        done.resolve(await act());
      } catch (error) {
        return done.reject(error);
      }
      const { isOther, reportError } = await over.promise;
      if (!isOther) {
        reopened.resolve();
        return;
      }
      try {
        await this.#callWhenOpen('The disk', () => this.#kernel.disk.open_again());
      } catch (error) {
        let failure = error;
        try {
          this.#closeAll();
        } catch (cleanupError) {
          failure = combineStoreErrors(error, cleanupError);
        }
        if (reportError) {
          reopened.reject(failure);
          return;
        }
        reopened.resolve();
        throw failure;
      }
      // Resume must install today's disk limit before workers thaw. Measuring needs its own turn,
      // so pass its result to the caller without waiting here. A cached sample belongs to the old kernel.
      if (reportError) {
        this.#space = null;
        this.#measure().then(() => reopened.resolve(), (error) => {
          if (action !== 'rewind') return reopened.reject(error);
          // The files have already gone back. Leave the machine running, but grant no
          // space from the old limit until a measurement of the new files succeeds.
          this.#kernel.disk.set_space(0, 0, 0);
          setLeft(this.#room, 0);
          tell(platform.parent, 'log', `Cannot measure disk space after rewind: ${error}`);
          this.#lookAgain();
          reopened.resolve();
        });
      } else {
        reopened.resolve();
        this.#measure().catch(() => {});
      }
    }).catch((error) => tell(platform.parent, 'panic', (error as Error).stack ?? String(error)));
    return done.promise;
  }

  /** The kernel's memory is another one, and this worker has another place in it. */
  #move(addresses: DiskAddresses): void {
    const words = new Int32Array(this.#kernel.memory.buffer);
    // `#run` may be waiting for the old bell.
    Atomics.notify(words, this.#addresses.bell / 4);
    this.#addresses = addresses;
    this.#kernel.host.attach(addresses.thread, 0, addresses.stack);
  }

  #closeAll(): void {
    this.#files.clear();
    this.#stores.closeAll();
  }

  /** Deletes the stores of a container or a volume. `name` is what both begin with. */
  #delete(name: string): Promise<void> {
    return this.#inTurn(async () => {
      let decided = false;
      try {
        await this.#deleteFiles(name);
      } catch (error) {
        if (!name.startsWith('container-') || !(error instanceof KernelError && error.number === EBUSY)) throw error;
        // First the mark. If that fails, nothing has happened yet, and the container is still whole.
        await markRemoved(this.#folder, name);
        decided = true;
        // Once the mark is written, the removal is decided; any later deletion failure retries.
        try {
          await this.#deleteFiles(name, true);
        } catch {
          this.#retryDelete.add(name);
          this.#armDeleteTimer(this.#change);
        }
      }
      try {
        this.#deleted.add(`${name}.json`);
        await this.#folder.delete(`${name}.json`);
      } catch (error) {
        if (!decided) throw error;
        this.#retryJson.add(name);
        this.#armDeleteTimer(this.#change);
      }
    });
  }

  /**
   * Forgets `name` in the kernel and deletes its stores when not in use. When `mayDefer` is true
   * and another container still holds an open file, returns true and leaves deletion to the kernel
   * once the last file closes (and to `tidy` via `${name}.removed` if the tab closes first).
   */
  async #deleteFiles(name: string, mayDefer = false): Promise<boolean> {
    const deferred = await this.#callWhenOpen(name, () =>
      this.#kernel.withBytes(name, (address, length) => this.#kernel.disk.forget(address, length, mayDefer ? 1 : 0)));
    if (deferred === 1) return true;
    this.#toDelete.delete(name);
    this.#retryDelete.delete(name);
    this.#deleted.add(`${name}.index`).add(`${name}.data`).add(`${name}.removed`);
    // Without its index, a data store means nothing. So this is safe at any moment.
    await this.#folder.delete(`${name}.index`);
    await this.#folder.delete(`${name}.data`);
    await this.#folder.delete(`${name}.removed`);
    return false;
  }

  #armDeleteTimer(change: number): void {
    if (this.#deleteTimer) return;
    this.#deleteTimer = setTimeout(() => {
      this.#deleteTimer = undefined;
      if (this.#change !== change) {
        this.#retryDelete.clear();
        this.#retryJson.clear();
        return;
      }
      for (const name of this.#retryDelete) this.#toDelete.add(name);
      this.#retryDelete.clear();
      for (const name of this.#retryJson) this.#toDeleteJson.add(name);
      this.#retryJson.clear();
      this.#ring();
    }, LOOK_AGAIN);
  }

  /** Deletes stores whose last open file has closed. Retries later on error, like `#renew`. */
  #deleteDeferred(): Promise<void> {
    return this.#inTurn(async () => {
      const change = this.#change;
      const names = [...this.#toDelete];
      this.#toDelete.clear();
      for (const name of names) {
        this.#toDeleteJson.delete(name);
        this.#retryJson.delete(name);
        try {
          this.#deleted.add(`${name}.index`).add(`${name}.data`).add(`${name}.json`).add(`${name}.removed`);
          await this.#folder.delete(`${name}.index`);
          await this.#folder.delete(`${name}.data`);
          await this.#folder.delete(`${name}.json`);
          await this.#folder.delete(`${name}.removed`);
        } catch {
          this.#retryDelete.add(name);
        }
      }
      const jsons = [...this.#toDeleteJson];
      this.#toDeleteJson.clear();
      for (const name of jsons) {
        try {
          this.#deleted.add(`${name}.json`);
          await this.#folder.delete(`${name}.json`);
        } catch {
          this.#retryJson.add(name);
        }
      }
      if (this.#retryDelete.size > 0 || this.#retryJson.size > 0) this.#armDeleteTimer(change);
    });
  }

  /**
   * Gives a container or a volume the files that another one has now. Programs go on changing those:
   * what they overwrite is kept as for a moment, until it is copied.
   */
  async #copy(from: string, to: string, replaces: boolean): Promise<void> {
    if (from === to || ![from, to].every(goesBack)) throw new Error(`${from} cannot be copied to ${to}`);
    const { moment, signal } = await this.#alone(async () => {
      if (replaces) await this.#deleteFiles(to);
      else if ((await this.#folder.list()).includes(`${to}.index`)) throw new Error(`There is a ${to} already`);
      await this.#callWhenOpen(from, () => this.#kernel.disk.sync());
      return { moment: await this.#folder.begin(), signal: this.#copying.signal };
    });
    const inTurn: InTurn = (act) => this.#inTurn(act);
    try {
      const look = await inTurn(() => this.#folder.look(moment, [`${from}.data`, `${from}.index`]));
      try {
        await copyStores({ folder: this.#folder, inTurn, signal }, look, from, to);
      } finally {
        await inTurn(() => look.close());
      }
    } finally {
      // If there was no more room on the disk, it is gone already.
      await this.#alone(() => this.#folder.forget(moment)).catch(() => {});
    }
  }

  /** What is still being copied does not count any more. */
  #endCopies(): void {
    this.#copying.abort(new Error('The machine went back or stopped before everything was copied'));
    this.#copying = new AbortController();
  }

  async #remember(name: string, text: string): Promise<void> {
    const file = `${name}.json`;
    if (name === SIZE || name.startsWith('container-')) {
      // A failed write or flush can change bytes. After an interruption, tidy removes unfinished copies.
      const copy = `copy-${file}`;
      try {
        await this.#writeText(copy, text);
        await this.#folder.replaceMetadata(copy, file);
      } catch (error) {
        try {
          await this.#folder.delete(copy);
        } catch (cleanup) {
          throw combineStoreErrors(error, cleanup);
        }
        throw error;
      }
    } else await this.#writeText(file, text);
    this.#texts.set(name, text);
  }

  async #writeText(file: string, text: string): Promise<void> {
    const store = await this.#folder.open(file, 'change');
    try {
      const bytes = new TextEncoder().encode(text);
      store.resize(bytes.length);
      store.write(bytes, 0);
      store.flush();
    } finally {
      store.close();
    }
  }

  /** Returns null if there is no such text. */
  async #recall(name: string): Promise<string | null> {
    if (this.#isGone) return this.#texts.get(name) ?? null;
    let store;
    try {
      store = await this.#folder.open(`${name}.json`, 'read');
    } catch (error) {
      if (error instanceof StoreError && error.number === ENOENT) return null;
      throw error;
    }
    try {
      const bytes = new Uint8Array(store.size());
      store.read(bytes, 0);
      const text = new TextDecoder().decode(bytes);
      this.#texts.set(name, text);
      return text;
    } finally {
      store.close();
    }
  }

  // --- The loop --------------------------------------------------------------------------

  /** Answers messages, and does what the kernel wants in between. */
  serve(): void {
    const { parent } = platform;
    serve({
      ...parent,
      listen: (handler) => parent.listen((message) => {
        this.#received++;
        this.#unanswered++;
        handler(message);
        this.#arrival.resolve();
        this.#arrival = Promise.withResolvers();
      }),
      post: (message, transfer) => {
        this.#unanswered--;
        // After the answer, the kernel's memory can become another one.
        this.#ring();
        parent.post(message, transfer);
      },
    }, this.methods);
    tell(parent, 'ready', null);
    this.#run().catch((error) => tell(parent, 'panic', (error as Error).stack ?? String(error)));
  }

  /** Lets `#run` look again. */
  #ring(): void {
    const words = new Int32Array(this.#kernel.memory.buffer);
    Atomics.add(words, this.#addresses.bell / 4, 1);
    Atomics.notify(words, this.#addresses.bell / 4);
  }

  async #run(): Promise<never> {
    const { disk, memory } = this.#kernel;
    for (;;) {
      if (this.#toDelete.size > 0 || this.#toDeleteJson.size > 0) await this.#deleteDeferred();
      if (this.#shorter.size > 0) await this.#renew();
      const words = new Int32Array(memory.buffer);
      const [messages, bell] = [this.#addresses.messages / 4, this.#addresses.bell / 4];
      if (this.#unanswered === 0 && !this.#isBusy && !this.#measuring && !this.#looking && !this.#deleteTimer) {
        // Only a message can bring something new for JavaScript, so this sleeps in the kernel.
        disk.serve(this.#received);
        const arrival = this.#arrival.promise;
        if (Atomics.load(new Int32Array(memory.buffer), messages) !== this.#received) await arrival;
        continue;
      }
      const value = Atomics.load(words, bell);
      const wait = Atomics.waitAsync(words, bell, value, this.#isBusy ? Infinity : disk.work());
      await (wait.async ? wait.value : nextTurn());
    }
  }
}

platform.parent.listen(async (start: DiskStart) => {
  try {
    (await DiskWorker.start(start)).serve();
  } catch (error) {
    tell(platform.parent, 'panic', troubleOf(error as Error));
  }
});
