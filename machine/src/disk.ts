// The kernel thread's side of the disk: starts the disk worker, and asks it to open
// and to delete the files of containers and volumes. See "Files and disk" in
// docs/machine.md.

import type { DiskStamp, DiskStampCheck } from './disk-generation.ts';
import type { DiskAddresses, DiskStart, Sizes } from './disk-worker.ts';
import type { Folder } from './images/host.ts';
import type { Kernel } from './kernel.ts';
import type { Platform, WorkerHandle } from './platform.ts';
import { Caller } from './rpc.ts';
import type { StoreSize } from './store-history.ts';
import { streamStores, takeStores } from './store-stream.ts';
import { storedThings, storeName } from './stored.ts';
import { createRoom, type SharedRoom } from './shared-room.ts';
import { type Place, type Rescued, RuntimeError, type Space, type Stored } from './types.ts';

export interface DiskOptions {
  /** Where the stores are: a folder in OPFS, or a path in Node. */
  folder: Folder;
  /** For others that write to the same disk. */
  room?: SharedRoom;
  /** How much memory to use for what was read or written, in bytes. */
  cacheSize?: number;
  /** When this much waits to be written, programs that write have to wait too. */
  unwritten?: number;
  /** Keeps what containers change in memory. It is gone when the container is removed. */
  containersInMemory?: boolean;
}

/** From the kernel's `Counts`, in crates/wci-disk. */
export interface DiskCounts {
  /** Calls to the disk, and how many bytes that was. */
  reads: number;
  read: number;
  writes: number;
  written: number;
  flushes: number;
  /** Pages that were in memory, and that somebody had to wait for. */
  hits: number;
  misses: number;
  /** Bytes in memory, and those with changes that are not written yet. */
  inUse: number;
  unwritten: number;
  /** How often somebody waited for the disk, other than for a page. */
  waits: number;
}

/** The files of a container or a volume that are open. The kernel mounts them by this number. */
export type OpenFiles = number;

/** A directory in files that are open. */
export interface Directory {
  files: OpenFiles;
  node: bigint;
}

/** The kernel's memory never becomes smaller, so all of this stays in use once it was needed. */
const CACHE_SIZE = 128 << 20;
const UNWRITTEN = 48 << 20;

/** How long `stop` waits for a disk that does not answer, in milliseconds. */
const PATIENCE = 5000;

/** From then on, people want to know what they wait for, in milliseconds. */
const LONG = 3000;
/** The disk worker does these beside its queue, or in many short turns, so nobody waits for them. */
const HOLDS_NOBODY = new Set(['stayAwake', 'space', 'sizes', 'setSize', 'copy']);
/** What the disk does, for people who wait for it. */
const WORDS: Record<string, string> = {
  openContainer: 'opening the files of a container',
  openVolume: 'opening a volume',
  openImage: 'opening an image',
  fill: 'copying files of an image to a volume',
  delete: 'deleting files',
  seal: 'encrypting a volume',
  rescue: 'repairing damaged files',
  sync: 'saving what programs have written',
  writeOut: 'saving what programs have written',
  saveAgain: 'saving everything again',
  beginMoment: 'keeping a moment',
  beginCheckpoint: 'saving a checkpoint',
  prepareRestore: 'restoring a checkpoint',
  setBack: 'going back to a moment',
  endToTake: 'going back to a moment',
};

const START_SIZE = 16;
const COUNTS = 10;

export class Disk {
  readonly #kernel: Kernel;
  readonly #limits: { cacheSize: number; unwritten: number };
  /** What containers change is gone when the kernel forgets them. */
  readonly isInMemory: boolean;
  /** Shared with the kernel thread when it writes checkpoint memory outside the disk worker. */
  readonly room: SharedRoom;
  readonly #worker: WorkerHandle;
  readonly #caller: Caller;
  #addresses: DiskAddresses;

  /** What it has not answered yet, the oldest first. It does one after the other. */
  readonly #asked = new Set<{ what: string; since: number }>();

  /** Since the disk stands still, the kernel has got another memory. */
  #hasOtherMemory = false;

  /** Rejects if the folder cannot be used. Nothing else works before this. */
  readonly ready: Promise<void>;

  constructor(
    platform: Platform,
    kernel: Kernel,
    { base, module, started, onPanic, onLog }: {
      base: string;
      module: WebAssembly.Module;
      /** For the clock. */
      started: number;
      onPanic(text: string): void;
      onLog(text: string): void;
    },
    { folder, room = createRoom(), cacheSize = CACHE_SIZE, unwritten = UNWRITTEN, containersInMemory = false }: DiskOptions,
  ) {
    this.#kernel = kernel;
    this.#limits = { cacheSize, unwritten };
    this.isInMemory = containersInMemory;
    this.room = room;
    this.#addresses = this.#prepare();

    const ready = Promise.withResolvers<void>();
    this.ready = ready.promise;
    this.ready.catch(() => {}); // Not everybody looks at it at once.
    const fail = (text: string) => {
      ready.reject(new Error(text));
      onPanic(text);
    };
    this.#worker = platform.startWorker('disk-worker', { name: 'disk', base });
    this.#worker.onError((error) => fail(error.stack ?? String(error)));
    this.#worker.post({ module, memory: kernel.memory, started, folder, room, ...this.#addresses } satisfies DiskStart);
    this.#caller = new Caller(this.#worker, (news, value) => {
      if (news === 'ready') ready.resolve();
      else if (news === 'log') onLog(value);
      else fail(value);
    });
  }

  /** Tells the kernel about the disk worker. If it knows it already, this only finds the addresses. */
  #prepare(): DiskAddresses {
    const { host, memory } = this.#kernel;
    const { cacheSize, unwritten } = this.#limits;
    const [thread, stack, messages, bell] = this.#kernel.with(START_SIZE, (address) => {
      this.#kernel.check(host.prepare_disk(cacheSize, unwritten, address), 'The disk');
      return new Uint32Array(memory.buffer, address, START_SIZE / 4).slice();
    });
    return { thread, stack, messages, bell };
  }

  #call<T = void>(method: string, ...args: unknown[]): Promise<T> {
    // The worker may be asleep in the kernel, where no message reaches it. This counts the message
    // before it sends it. When a worker has got more than were counted, it would wait for the next one.
    const { messages, bell } = this.#addresses;
    const words = new Int32Array(this.#kernel.memory.buffer);
    Atomics.add(words, messages / 4, 1);
    const asked = { what: method, since: performance.now() };
    if (!HOLDS_NOBODY.has(method)) this.#asked.add(asked);
    const answer = this.#caller.call<T>(method, ...args).finally(() => this.#asked.delete(asked));
    Atomics.add(words, bell / 4, 1);
    Atomics.notify(words, bell / 4);
    return answer;
  }

  /** The page goes away. From now on the worker does its work without ever sleeping in the kernel. */
  stayAwake(): void {
    void this.#call('stayAwake').catch(() => {});
  }

  /** What others have waited for longer than a moment, for people. Null if it answers soon. */
  waitsFor(): string | null {
    const [first] = this.#asked;
    if (!first || performance.now() - first.since < LONG) return null;
    return WORDS[first.what] ?? 'busy';
  }

  /** Opens the files of a container, or creates them on top of its image. */
  openContainer(id: string, image: string): Promise<OpenFiles> {
    return this.#call<OpenFiles>('openContainer', id, image, this.isInMemory).catch((error) => {
      throw damaged(error, `The files of the container ${id} are`, 'What is in its image and in its volumes is still there. Its row in Cauldron has a button that repairs it with what can still be read.');
    });
  }

  /** Opens a volume, or creates an empty one. */
  openVolume(name: string): Promise<OpenFiles> {
    return this.#call<OpenFiles>('openVolume', storeName(name)).catch((error) => {
      const rescue = `docker volume create --opt rescue=${name} ${name}`;
      throw damaged(error, `The volume ${name} is`, `This repairs it with what can still be read, and keeps the damaged one as ${name}-damaged: ${rescue}`);
    });
  }

  /** Opens an image by its ID, for mounting it in containers that were made from another one. */
  openImage(id: string): Promise<OpenFiles> {
    return this.#call('openImage', id);
  }

  /** Copies what is in one directory to another, if that is still empty. */
  fill(to: Directory, from: Directory): Promise<void> {
    return this.#call('fill', to, from);
  }

  /** Notes something about a container that has to survive a restart. It is deleted with it. */
  async remember(id: string, text: string): Promise<void> {
    // What is in memory does not survive one either.
    if (!this.isInMemory) await this.#call('remember', `container-${id}`, text);
  }

  /** Returns null if there is no such container. */
  recall(id: string): Promise<string | null> {
    return this.#call('recall', `container-${id}`);
  }

  /** Deletes what a container has changed. Nothing may use it any more. */
  deleteContainer(id: string): Promise<void> {
    return this.#call('delete', storesOf({ container: id }));
  }

  deleteVolume(name: string): Promise<void> {
    return this.#call('delete', storesOf({ volume: name }));
  }

  /**
   * Keeps one of Cauldron's own volumes encrypted from now on, or no longer without a key. Until it has got its key, an
   * encrypted one cannot be opened.
   */
  sealVolume(name: string, key: Uint8Array | null): Promise<void> {
    if (!name.startsWith('.')) throw new RuntimeError('failed', `Only Cauldron's own volumes can be encrypted, and not ${name}`);
    return this.#call('seal', storesOf({ volume: name }), key);
  }

  /** Gives a container or volume the files that another one has now. If it has some already, `replaces` deletes them. */
  copy(from: Place, to: Place, replaces: boolean): Promise<void> {
    return this.#call('copy', storesOf(from), storesOf(to), replaces);
  }

  /**
   * Gives a new volume what can still be read of one that is damaged, and says what that is. The
   * damaged one stays as it is, unless both are the same.
   */
  async rescueVolume(from: string, to: string): Promise<Rescued> {
    if (from !== to) await this.copy({ volume: from }, { volume: to }, false);
    try {
      return await this.#call('rescue', storesOf({ volume: to }), '');
    } catch (error) {
      if (from !== to) await this.deleteVolume(to).catch(() => {});
      throw damaged(error, `The volume ${from} is`, 'Nothing of it can be read any more.');
    }
  }

  /** The names of all volumes. */
  volumes(): Promise<string[]> {
    return this.#call<string[]>('volumes').then((names) => names.map((name) => name.replace(/\+(.)/g, (_, letter: string) => letter.toUpperCase())));
  }

  /** Does the same with the files of a container, and changes them. */
  async rescueContainer(id: string, image: string): Promise<Rescued> {
    return this.#call<Rescued>('rescue', storesOf({ container: id }), image).catch((error) => {
      throw damaged(error, `The files of the container ${id} are`, 'Nothing of them can be read any more. A new container from the same image works.');
    });
  }

  /**
   * Resolves when everything written so far is with the browser. From then on, it survives if somebody
   * closes the tab, but maybe not if the PC loses its power.
   */
  writeOut(): Promise<void> {
    return this.#call('writeOut');
  }

  /** What takes the room, with the real lengths of the stores, and the measured space from the same moment. */
  async stored(): Promise<{ stored: Stored[]; space: Space }> {
    const { sizes, used, onDisk, space } = await this.#call<Sizes>('sizes');
    const stored: Stored[] = [...storedThings(sizes), { kind: 'all', id: '', size: onDisk }, { kind: 'used', id: '', size: used }];
    return { stored, space };
  }

  /** How much can be saved. This measures it, which takes some milliseconds. */
  space(): Promise<Space> {
    return this.#call('space');
  }

  /** After the browser has deleted all files. Writes what is open to new ones. */
  saveAgain(): Promise<Space> {
    return this.#call('saveAgain');
  }

  /** A null size restores the host capacity. A limit below current use leaves the disk unchanged. */
  setSize(size: number | null): Promise<Space> {
    return this.#call('setSize', size);
  }

  /** Resolves when everything written so far is safe, also if the PC loses its power. */
  sync(): Promise<void> {
    return this.#call('sync');
  }

  /**
   * Flushes all kernel writes and captures a durable `DiskStamp`. After that, nothing on the disk
   * changes and the disk worker does not touch the kernel's memory until `goOn` or `goOnAndReopen`.
   */
  beginCheckpoint(generation: number): Promise<DiskStamp> {
    return this.#call('beginCheckpoint', generation);
  }

  /** Verifies a captured `DiskStamp` inside the disk worker without mutating any store. */
  verifyStamp(expected: DiskStamp): Promise<DiskStampCheck> {
    return this.#call('verifyStamp', expected);
  }

  /**
   * Verifies `expected` against the live disk, then closes open stores and stands still so the
   * kernel can load restored memory before `goOnAndReopen`. Rejects without modifying stores if
   * the disk does not match.
   */
  async prepareRestore(expected: DiskStamp): Promise<void> {
    await this.#call('prepareRestore', expected);
    this.#hasOtherMemory = true;
  }

  /**
   * Reopens the stores after `prepareRestore` or `setBack` and waits for the current disk budget.
   * If measurement fails on rewind, stores cannot grow until the next successful measurement.
   */
  async goOnAndReopen(): Promise<void> {
    const isOther = this.#hasOtherMemory;
    if (isOther) {
      this.#addresses = this.#prepare();
      this.#kernel.host.expect_files();
    }
    const words = new Int32Array(this.#kernel.memory.buffer);
    const messages = Atomics.load(words, this.#addresses.messages / 4) + 1;
    this.#hasOtherMemory = false;
    await this.#call('goOn', messages, isOther ? this.#addresses : undefined, true);
  }

  /**
   * Makes a moment out of how all containers and volumes are now, and returns its number. After that,
   * nothing on the disk changes, and the disk does not use the kernel's memory, until `goOn`. What
   * the kernel has not written yet stays in its memory.
   */
  beginMoment(): Promise<number> {
    return this.#call('beginMoment');
  }

  /**
   * Makes everything on the disk as it was at a moment. What has changed since the last one is
   * lost. Then it stands still, so that the kernel gets back the memory from that moment, too.
   */
  async setBack(moment: number): Promise<void> {
    await this.#call('setBack', moment);
    this.#hasOtherMemory = true;
  }

  /** Has to follow the last two, as soon as the kernel has the right memory. */
  goOn(): void {
    if (this.#hasOtherMemory) {
      this.#addresses = this.#prepare();
      this.#kernel.host.expect_files();
    }
    const words = new Int32Array(this.#kernel.memory.buffer);
    const messages = Atomics.load(words, this.#addresses.messages / 4) + 1;
    this.#call('goOn', messages, this.#hasOtherMemory ? this.#addresses : undefined).catch(() => {});
    this.#hasOtherMemory = false;
  }

  /** Nobody wants to go back to this moment any more. */
  forgetMoment(moment: number): Promise<void> {
    return this.#call('forgetMoment', moment);
  }

  /** Everything on the disk as it was at a moment, for `writeStores`. In the meantime, the machine goes on. */
  readStores(moment: number): ReadableStream<Uint8Array<ArrayBuffer>> {
    return streamStores(async () => {
      const { look, stores } = await this.#call<{ look: number; stores: StoreSize[] }>('look', moment);
      return {
        stores,
        read: (name, at, length) => this.#call('readAt', look, name, at, length),
        close: () => this.#call('closeLook', look),
      };
    });
  }

  /**
   * The opposite, for a folder without containers and volumes. After that, the disk stands still, as
   * after `setBack`, so that the kernel gets the memory of the same moment.
   */
  async writeStores(stream: ReadableStream<Uint8Array>): Promise<void> {
    await this.#call('beginToTake');
    try {
      await takeStores(stream, (name, piece, at) => this.#call('take', name, piece, at));
    } catch (error) {
      await this.#call('takeNothing');
      throw error;
    }
    await this.#call('endToTake');
    this.#hasOtherMemory = true;
  }

  /** Forgets everything in memory that is also on the disk. */
  dropCleanPages(): void {
    this.#kernel.host.drop_clean_pages();
  }

  counts(): DiskCounts {
    const [reads, read, writes, written, flushes, hits, misses, inUse, unwritten, waits] = this.#kernel.with(8 * COUNTS, (address) => {
      this.#kernel.host.count_disk(address);
      return Array.from(new BigUint64Array(this.#kernel.memory.buffer, address, COUNTS), Number);
    });
    return { reads, read, writes, written, flushes, hits, misses, inUse, unwritten, waits };
  }

  /**
   * Makes everything safe, and ends the worker. Programs must not be stopped before that,
   * because they could have a lock that this needs.
   */
  async stop(): Promise<void> {
    const late = new Promise((resolve) => setTimeout(resolve, PATIENCE));
    await Promise.race([this.#call('close').catch(() => {}), late]);
    this.kill();
  }

  /** Ends the worker at once. What was not written yet is lost. */
  kill(): void {
    this.#worker.terminate();
    this.#caller.fail(new Error('The disk was stopped'));
  }
}

/** Says what is damaged and what that means for people, if that is the problem. */
function damaged(error: unknown, what: string, advice: string): unknown {
  const { kind, message } = error as Partial<RuntimeError>;
  if (kind !== 'damaged') return error;
  return new RuntimeError('damaged', `${what} damaged and cannot be opened. ${advice} (${message})`);
}

/** What the stores of a container or a volume are called, without the ending. */
const storesOf = (place: Place): string =>
  'container' in place ? `container-${place.container}` : `volume-${storeName(place.volume)}`;
