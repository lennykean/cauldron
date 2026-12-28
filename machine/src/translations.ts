// Translated code that all containers share.
//
// The programs of a container translate their hot code themselves, and share it in a library (code.ts).
// No other container gets that, because a hostile program can put anything into it. This is the other
// way. Programs only say which addresses they have looked for. This thread reads the code from the file,
// and a worker outside of all programs translates it (translator.ts). So the result depends on nothing
// but the file, and everybody can use it. A wrong address does no harm: its region does exactly what
// happens when a program jumps there.
//
// All regions for the code of a file are in one module, or a few. The browser compiles that much faster
// than thousands of small ones. It compiles each function when somebody calls it for the first time, and
// an optimized version later, and both are there for all workers.
//
// Compiled code needs about 6.5 times the memory of the modules. So only the code that programs run often
// gets regions, and these only go where a program has been.
//
// The modules also stay on disk, in packs (packs.ts). They come back before a container of an image with the
// same files starts.

import { Gate } from './gate.ts';
import { FROM_IMAGE, type Kernel, readIdentity } from './kernel.ts';
import { nextTurn } from './next-turn.ts';
import type { Pack } from './packs.ts';
import type { PacksStart } from './packs-worker.ts';
import type { Platform, WorkerHandle } from './platform.ts';
import { Caller } from './rpc.ts';

/** Code of a file, as a process has it in its memory. A translation is right for exactly this. */
export interface FileCode {
  /** The processor that the program was made for, as in its file. */
  machine: number;
  /** Which file, and which version of it. The same as `Start.identity`. */
  identity: string;
  path: string;
  /** Where it is in the memory of the process, and where it begins in the file. */
  start: number;
  length: number;
  offset: number;
  /** What the addresses of the process can mean, see `guest::memory_mode`. Its code depends on that. */
  memoryMode: number;
}

/** What a program has looked for, and nobody had. */
export interface Wanted extends FileCode {
  /** How many translations of this code it had. */
  had: number;
  /** Addresses that it has reached a few times. */
  warm: Uint32Array;
  /** Addresses that it has reached often. */
  hot: Uint32Array;
}

/** A wasm module with regions for some of the code of a file. */
export interface Translation {
  /** See `nameOf`. */
  name: string;
  module: WebAssembly.Module;
  /** The addresses of the regions, sorted. In shared memory. */
  regions: Uint32Array;
  /** The size of the module. */
  bytes: number;
  /** Its name on disk. */
  pack?: string;
}

/** What has changed for a worker since the last time. */
export interface TranslationNews {
  added: Translation[];
  /** The names of code whose translations are gone. */
  removed: string[];
}

/** What a worker has heard of. */
export interface KnownTranslations {
  version: number;
  translations: Set<Translation>;
}

/** What the translator gets. */
export interface Job {
  file: FileCode;
  /** What the file has there, in shared memory. */
  code: Uint8Array;
  targets: Uint32Array;
  /** How many of the targets, from the first one on, get a region even if they are part of another one. */
  always: number;
  /** All addresses that programs have reached. The regions leave out the rest of the code. */
  seen: Uint32Array;
}

export type Translated = Omit<Translation, 'name'>;

export interface TranslationCounts {
  /** How many pieces of code have translations. */
  files: number;
  modules: number;
  regions: number;
  bytes: number;
  /** Milliseconds that the translator has worked. */
  time: number;
}

/** Tells what a translation is for. */
export const nameOf = ({ machine, identity, start, length, offset, memoryMode }: FileCode): string =>
  `${machine},${identity},${start},${length},${offset},${memoryMode}`;

// What happens with an address.
/** Programs get there, but not often. No region begins there, but others can go on there. */
const WARM = 1;
/** It waits for a region. */
const HOT = 2;
/** It was part of a job. If it is inside of another region, it did not get one of its own. */
const DONE = 3;
/** It was hot again for a program that had this translation. So programs jump right there, and it needs its own region. */
const FORCED = 4;

/** Some code of a file, and what programs want of it. */
interface Code {
  name: string;
  file: FileCode;
  /** The last container where a program had this code, and when. It has the file. */
  container: number;
  since: number;
  /** What has become of every address that somebody has asked for. */
  asked: Map<number, number>;
  /** Those that nobody has translated yet. */
  open: Set<number>;
  /** The code itself, as far as it was read. */
  contents: { bytes: Uint8Array; size: number; isWhole: boolean } | undefined;
  translations: Translation[];
}

export interface TranslationOptions {
  /** About how much memory all of this may need, with what the browser makes of the modules. */
  maxMemory: number;
  /**
   * Code that was in use in the last so many milliseconds does not make room for more of the same container.
   * A build can need more than there is. Each of its programs would throw out what the next one asks for again.
   */
  minAge: number;
  /** After this many milliseconds without work, the translator goes. It keeps a lot of memory. */
  idleTime: number;
  /**
   * A program that starts asks for more all the time. All of it should get into one module, so
   * nothing happens before nobody has asked for so many milliseconds, or the program is over.
   */
  quietTime: number;
  /** But this is the longest time that anybody waits. */
  maxWait: number;
  /**
   * How many milliseconds of work a container can ask for, at once and later in each second. A hostile
   * program could ask for something new all the time.
   */
  budget: number;
  budgetPerSecond: number;
  /** How long a container waits for the packs of its image, in milliseconds. */
  patience: number;
}

export const DEFAULT_OPTIONS: TranslationOptions = {
  maxMemory: 512 << 20, minAge: 60_000, idleTime: 10_000, quietTime: 1500, maxWait: 5000, budget: 30_000, budgetPerSecond: 20,
  patience: 1000,
};

/** Fewer new addresses than this are not worth a module. If there are many modules, it takes more and more. */
const MIN_ADDRESSES = 16;
const FEW_MODULES = 8;
/** Programs can ask for any address, so there is a limit for the code of a file. */
const MAX_ADDRESSES = 32_768;
// About how much memory things need. The first one is far too much, so that there are never too many of them.
const FILE_SIZE = 512 << 10;
const ADDRESS_SIZE = 64;
/** For each byte of a module, once the browser has compiled it. Chrome needed 6.5 for the programs of a Go build. */
const COMPILED_SIZE = 6.5;
/** The module of a region that nobody has translated yet. */
const REGION_SIZE = 3000;
/** How much code of files is in memory at once. The code of Node has 60 MB. */
const MAX_CONTENTS = 128 << 20;

/** How much to read from the kernel at once. Between two pieces, this thread does what else there is. */
const PIECE = 1 << 20;
/** About how many milliseconds it takes to read a byte and give it to the translator. */
const TIME_TO_READ = 2 / PIECE;

/** The processors that the translator knows, as in program files. See cpu/crates/translator. */
const MACHINES = [183];

/** After this many errors, there is something wrong with the translator itself. */
const MAX_FAILURES = 5;

export class Translations {
  readonly #platform: Platform;
  readonly #kernel: Kernel;
  readonly #start: PacksStart;
  readonly #options: TranslationOptions;
  readonly #onLog: (text: string) => void;
  readonly #gate: Gate;
  /** By name. The one that somebody asked for last is at the end. */
  readonly #codes = new Map<string, Code>();
  readonly #queue = new Set<Code>();
  readonly #counts: TranslationCounts = { files: 0, modules: 0, regions: 0, bytes: 0, time: 0 };
  /** The images whose packs are there, or on their way. */
  readonly #images = new Map<string, Promise<void>>();
  /** What is left of each container's budget, and when that was. */
  readonly #budgets = new Map<number, { left: number; since: number }>();
  #failures = 0;
  /** Changes with every translation that comes or goes. */
  #version = 0;
  #work: Promise<void> | undefined;
  /** When to begin, and when it began to wait for that. */
  #due = 0;
  #waitsSince = 0;
  #isClosed = false;
  /** How many calls the worker has not answered yet. */
  #calls = 0;
  #worker: { handle: WorkerHandle; caller: Caller } | undefined;
  #timer: ReturnType<typeof setTimeout> | undefined;

  /** The machine cannot go back while somebody is in the gate. */
  constructor(
    platform: Platform,
    kernel: Kernel,
    start: PacksStart,
    onLog: (text: string) => void = () => {},
    options: Partial<TranslationOptions> = {},
    gate = new Gate(),
  ) {
    this.#platform = platform;
    this.#kernel = kernel;
    this.#start = start;
    this.#onLog = onLog;
    this.#options = { ...DEFAULT_OPTIONS, ...options };
    this.#gate = gate;
    // It looks which packs there are, so that the first container does not wait for that.
    if (start.packs) this.#startWorker();
  }

  /**
   * Brings what earlier visits have translated for the files of an image. Called for a new container, and
   * again right before its start, which waits for it for a while.
   */
  prepare(container: number, image: string): Promise<void> {
    if (!this.#start.packs || this.#isClosed) return Promise.resolve();
    let loading = this.#images.get(image);
    if (!loading) {
      loading = this.#load(container, image).catch((error) => {
        if (!this.#isClosed) this.#onLog(`Cannot bring translated code for ${image}: ${(error as Error).message}`);
      });
      this.#images.set(image, loading);
    }
    return Promise.race([loading, delay(this.#options.patience)]);
  }

  /** How many bytes are on disk for the next visit. */
  async keptSize(): Promise<number> {
    return this.#worker ? this.#worker.caller.call('size') : 0;
  }

  /** Deletes that. The next visit translates again, which only takes time. */
  async forget(): Promise<void> {
    await this.#worker?.caller.call('clear');
  }

  /**
   * A program in a container has looked for code of an image that nobody had. `isOver`: it has ended. Then the
   * lists of code where it had everything are empty.
   */
  want(container: number, wanted: Wanted[], isOver: boolean): void {
    if (this.#isClosed || this.#budgetOf(container) <= 0) return;
    for (const { warm, hot, had, ...file } of wanted) {
      // A program can write any number where its worker reads the identity.
      if (!MACHINES.includes(file.machine) || !isOfImage(file.identity)) continue;
      const code = this.#use(file, container, warm.length + hot.length > 0);
      if (!code) continue;
      const hadAll = had === code.translations.length;
      for (const address of warm) if (!code.asked.has(address)) this.#set(code, address, WARM);
      for (const address of hot) {
        const level = code.asked.get(address) ?? 0;
        if (level < HOT) this.#set(code, address, HOT);
        else if (level === DONE && hadAll) this.#set(code, address, FORCED);
      }
      if (isWorthIt(code)) this.#queue.add(code);
    }
    if (!this.#queue.size) return;
    const now = performance.now();
    if (!this.#work) this.#waitsSince = now;
    this.#due = isOver ? now : Math.min(now + this.#options.quietTime, this.#waitsSince + this.#options.maxWait);
    if (this.#work) return;
    this.#work = this.#translateAll().finally(() => (this.#work = undefined));
  }

  /**
   * A container is about to go, and its files with it. What the translator still needs of them is read
   * now, without any pause. Its number can belong to another container after this.
   */
  removeContainer(container: number): void {
    for (const code of this.#queue) if (code.container === container) while (this.#readPiece(code)) {}
    this.#budgets.delete(container);
  }

  /** What a worker does not know yet. From then on, it does. */
  newsFor(worker: KnownTranslations): TranslationNews | undefined {
    if (worker.version === this.#version) return undefined;
    worker.version = this.#version;
    const known = worker.translations;
    worker.translations = new Set([...this.#codes.values()].flatMap(({ translations }) => translations));
    return {
      added: [...worker.translations].filter((translation) => !known.has(translation)),
      removed: [...new Set([...known].filter((translation) => !worker.translations.has(translation)).map(({ name }) => name))],
    };
  }

  /** Waits until everything is translated. */
  async finish(): Promise<void> {
    while (this.#work) await this.#work;
  }

  count(): TranslationCounts {
    return { ...this.#counts };
  }

  close(): void {
    this.#isClosed = true;
    this.#queue.clear();
    this.#stopWorker();
  }

  /** What is known about code that a container uses now, if there is anything or something is wanted, and there is room. */
  #use(file: FileCode, container: number, isWanted: boolean): Code | undefined {
    const name = nameOf(file);
    const since = performance.now();
    const old = this.#codes.get(name);
    if (!old && !(isWanted && this.#makeRoom(container, FILE_SIZE))) return undefined;
    const code = old ?? { name, file, container, since, asked: new Map(), open: new Set(), contents: undefined, translations: [] };
    this.#codes.delete(name);
    this.#codes.set(name, code);
    return Object.assign(code, { file, container, since });
  }

  #set({ asked, open }: Code, address: number, level: number): void {
    if (asked.size >= MAX_ADDRESSES && !asked.has(address)) return;
    asked.set(address, level);
    if (level !== WARM) open.add(address);
  }

  /** How many milliseconds of work are left for a container. */
  #budgetOf(container: number): number {
    const { budget, budgetPerSecond } = this.#options;
    const known = this.#budgets.get(container);
    if (!known) return budget;
    return Math.min(budget, known.left + ((performance.now() - known.since) / 1000) * budgetPerSecond);
  }

  #charge(container: number, time: number): void {
    this.#budgets.set(container, { left: this.#budgetOf(container) - time, since: performance.now() });
  }

  /**
   * Is there room for so many bytes more? If not, the container that uses the most gives up what was not in
   * use for the longest time. So one that asks for more and more only loses its own, and only if it is old.
   */
  #makeRoom(container: number, bytes: number): boolean {
    for (;;) {
      const used = new Map([[container, bytes]]);
      for (const code of this.#codes.values()) used.set(code.container, (used.get(code.container) ?? 0) + sizeOf(code));
      const sizes = [...used].sort((a, b) => b[1] - a[1]);
      if (sizes.reduce((sum, [, size]) => sum + size, 0) <= this.#options.maxMemory) return true;
      const [largest] = sizes[0];
      const oldest = this.#codes.values().find((code) => code.container === largest);
      if (!oldest || (largest === container && performance.now() - oldest.since < this.#options.minAge)) return false;
      this.#forget(oldest);
    }
  }

  #forget(code: Code): void {
    this.#codes.delete(code.name);
    this.#queue.delete(code);
    if (!code.translations.length) return;
    // The next container brings it back, if it is on disk.
    this.#images.clear();
    this.#version++;
    this.#counts.files--;
    for (const translation of code.translations) this.#count(translation, -1);
  }

  #count({ regions, bytes }: Translation, sign: number): void {
    this.#counts.modules += sign;
    this.#counts.regions += sign * regions.length;
    this.#counts.bytes += sign * bytes;
  }

  // --- Translating ------------------------------------------------------------------------

  /** Translates one after the other, until there is nothing left. */
  async #translateAll(): Promise<void> {
    for (const code of this.#queue) {
      // This looks often, because a program can end while it waits.
      for (let left; (left = this.#due - performance.now()) > 0; ) await delay(Math.min(left, 50));
      const most = this.#makeRoomForSome(code);
      if (!most) {
        // What the program wants stays open, and it asks again.
        this.#queue.delete(code);
        continue;
      }
      while (await this.#gate.share(() => this.#readPiece(code))) await nextTurn();
      this.#queue.delete(code);
      try {
        // If it cannot be read, the container is gone. The next one with this file will bring it.
        if (code.contents) await this.#translate(code, code.contents.bytes, most);
      } catch (error) {
        if (this.#isClosed) return;
        this.#onLog(`Cannot translate ${code.file.path} for all containers: ${(error as Error).message}`);
        this.#forget(code);
        // Perhaps this container has found out how to break the translator. The others can go on.
        this.#charge(code.container, Infinity);
        this.#stopWorker();
        if (++this.#failures === MAX_FAILURES) return this.close();
      }
    }
  }

  /** Returns how many of the addresses that programs want have room, or 0 if that is not worth a module. */
  #makeRoomForSome(code: Code): number {
    for (let count = code.open.size; count >= MIN_ADDRESSES; count >>= 1) {
      // This can throw out the code itself. Then a program has to ask for it again.
      if (this.#makeRoom(code.container, COMPILED_SIZE * REGION_SIZE * count)) return this.#codes.get(code.name) === code ? count : 0;
    }
    return 0;
  }

  /** Translates what programs have asked for first, but not more than `most` addresses. */
  async #translate(code: Code, contents: Uint8Array, most: number): Promise<void> {
    const { file, container, asked } = code;
    const open = [...code.open].slice(0, most);
    for (const address of open) code.open.delete(address);
    // The beginning of a function comes before its loops, and has them in its region.
    const [forced, hot] = [FORCED, HOT].map((level) => open.filter((address) => asked.get(address) === level).sort((a, b) => a - b));
    for (const address of hot) asked.set(address, DONE);
    const targets = Uint32Array.from([...forced, ...hot]);
    const job: Job = { file, code: contents, targets, always: forced.length, seen: Uint32Array.from(asked.keys()) };
    const begin = performance.now();
    const translated = await this.#call<Translated | null>('translate', job);
    const time = performance.now() - begin;
    this.#counts.time += time;
    this.#charge(container, time);
    // It can be gone by now, because there was no room.
    if (!translated || this.#codes.get(code.name) !== code) return;
    this.#add(code, translated);
    this.#onLog(`translated ${file.path} for all containers: ${translated.regions.length} regions in ${translated.bytes} bytes, ` +
      `${time.toFixed(0)} ms`);
  }

  #add(code: Code, translated: Translated): void {
    const { regions } = translated;
    // All workers look for addresses in here.
    const sorted = new Uint32Array(new SharedArrayBuffer(regions.byteLength));
    sorted.set(regions);
    const translation: Translation = { name: code.name, ...translated, regions: sorted.sort() };
    if (!code.translations.length) this.#counts.files++;
    code.translations.push(translation);
    this.#count(translation, 1);
    this.#version++;
  }

  /**
   * Reads the next piece of the code, if the file is still the one that the program has. Returns whether
   * there is more to read. The file does not stay open, because nobody can remove a container while one of its files is.
   */
  #readPiece(code: Code): boolean {
    const { container, file: { path, identity, offset, length } } = code;
    if (code.contents?.isWhole || (!code.contents && !this.#makeRoomFor(length))) return false;
    const contents = (code.contents ??= { bytes: new Uint8Array(new SharedArrayBuffer(length)), size: 0, isWhole: false });
    const { bytes, size } = contents;
    const most = Math.min(PIECE, length - size);
    const { host } = this.#kernel;
    this.#charge(container, most * TIME_TO_READ);
    const file = this.#kernel.withBytes(path, (address, count) => host.open_file(container, address, count));
    // The upper half of the kernel's addresses looks negative, but errors are close to 0.
    const isOpen = file >= 0 || file < -4096;
    let read = -1;
    if (isOpen && this.#identify(file) === identity) {
      read = this.#kernel.with(PIECE, (buffer) => {
        const read = host.read_file(file, offset + size, buffer, most);
        if (read > 0) bytes.set(this.#kernel.bytes(buffer, read), size);
        return read;
      });
    }
    if (isOpen) host.close_file(file);
    if (read < 0) {
      code.contents = undefined;
      return false;
    }
    contents.size += read;
    contents.isWhole = read < most || contents.size === length;
    // The file can end in the middle of its last page.
    if (contents.isWhole) contents.bytes = bytes.subarray(0, contents.size);
    return !contents.isWhole;
  }

  /** Drops code of files that nobody waits for, the oldest first. Returns whether there is room for so many bytes. */
  #makeRoomFor(length: number): boolean {
    const read = [...this.#codes.values()].filter(({ contents }) => contents);
    let bytes = read.reduce((sum, { file }) => sum + file.length, length);
    for (const code of read) {
      if (bytes <= MAX_CONTENTS) break;
      if (this.#queue.has(code)) continue;
      code.contents = undefined;
      bytes -= code.file.length;
    }
    return bytes <= MAX_CONTENTS;
  }

  #identify(file: number): string {
    return this.#kernel.with(32, (address) => {
      this.#kernel.check(this.#kernel.host.identify_file(file, address), 'identify_file');
      return readIdentity(this.#kernel.memory, address);
    });
  }

  // --- Packs --------------------------------------------------------------------------------

  async #load(container: number, image: string): Promise<void> {
    const known = [...this.#codes.values()].flatMap(({ translations }) => translations.flatMap(({ pack }) => pack ?? []));
    await this.#call('load', container, image.replace(/^sha256:/, ''), known);
  }

  /** A pack has arrived that a container has asked for. */
  #take(container: number, { file, translation, seen }: Pack): void {
    if (!this.#makeRoom(container, COMPILED_SIZE * translation.bytes)) return;
    // The path comes with the first program that asks for something else in this file.
    const code = this.#use({ ...file, path: '' }, container, true);
    if (!code || code.translations.some(({ pack }) => pack === translation.pack)) return;
    for (const address of seen) if (!code.asked.has(address)) this.#set(code, address, WARM);
    // These have what they need.
    for (const address of translation.regions) code.asked.set(address, FORCED);
    this.#add(code, translation);
  }

  // --- The worker ---------------------------------------------------------------------------

  /** There was nothing to do for a while. Gives up what needs a lot of memory. */
  #rest(): void {
    for (const code of this.#codes.values()) code.contents = undefined;
    // The browser does not see how large shared memory is, so it would keep the files for as long as it likes.
    this.#platform.freeMemories();
    this.#worker?.caller.call('rest').catch(() => {});
  }

  async #call<T = void>(method: string, ...args: unknown[]): Promise<T> {
    const { caller } = this.#startWorker();
    clearTimeout(this.#timer);
    this.#calls++;
    try {
      return await caller.call<T>(method, ...args);
    } finally {
      if (--this.#calls === 0) this.#restLater();
    }
  }

  #restLater(): void {
    clearTimeout(this.#timer);
    if (!this.#isClosed) this.#timer = setTimeout(() => this.#rest(), this.#options.idleTime);
  }

  #startWorker(): { caller: Caller } {
    if (!this.#worker) {
      const handle = this.#platform.startWorker('packs-worker', { base: this.#start.base });
      const caller = new Caller(handle, (_news, { container, pack }) => this.#take(container, pack));
      handle.onError((error) => {
        caller.fail(error);
        this.#stopWorker();
      });
      this.#worker = { handle, caller };
      handle.post(this.#start);
    }
    return this.#worker;
  }

  #stopWorker(): void {
    clearTimeout(this.#timer);
    this.#worker?.caller.fail(new Error('The translator was stopped'));
    this.#worker?.handle.terminate();
    this.#worker = undefined;
  }
}

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Is the file still as its image has it? Only then do all containers have the same one. */
const isOfImage = (identity: string): boolean => (BigInt(identity.split(',', 1)[0]) & FROM_IMAGE) !== 0n;

const sizeOf = ({ asked, translations }: Code): number =>
  FILE_SIZE + ADDRESS_SIZE * asked.size + COMPILED_SIZE * translations.reduce((sum, { bytes }) => sum + bytes, 0);

/** Is there enough for another module? */
const isWorthIt = ({ open, translations }: Code): boolean =>
  open.size >= MIN_ADDRESSES * 2 ** Math.max(0, translations.length - FEW_MODULES);
