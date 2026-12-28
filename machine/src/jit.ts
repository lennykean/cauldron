// What is in the function table of one thread, and how translated code gets there.
//
// The emulator translates code that runs often into wasm modules. Their functions
// sit in the slots of a table, at a place that follows from the address of the
// code. docs/machine.md describes this under "Reusing translated code".
//
// It comes from three places:
//   - from this thread's own emulator, as new modules,
//   - from other programs in the same container, through the library (code.ts),
//   - from the translator outside of all programs (translations.ts). That is the code of whole
//     files.
//
// Nothing gets there before the program looks for it. Many threads only wait, and a
// module takes room in each worker that has it in its table.
//
// A table outlives the program that it was filled for. What the next program in
// this worker has in common with the last one is still there, for example the C
// library. The rest is taken out when `map` says that something else is at these
// addresses now.

import type { CodeLibrary } from './code.ts';
import { isFromImage, readIdentity } from './kernel.ts';
import { decodeBase64 } from './memory.ts';
import { type FileCode, nameOf, type Translation, type Wanted } from './translations.ts';

/** Where the slots begin. The emulator's own functions are below. */
export const SLOT_BASE = 8192;
export const SLOTS = 65_536;

/** Here a process has the address of its table for far addresses, or 0. See `TABLE_AT` in cpu/crates/guest. */
const TABLE_AT = 32;

/** The module from slots.wat. */
const SLOTS_MODULE =
  'AGFzbQEAAAABEQNgA39/fwF+YAF/AGACf38AAiACA2VudgZtZW1vcnkCAwGAgAQDZW52BXRhYmxlAXAAAAMEAwABAgcQAgRncm93AAEFY2xlYXIAAgkFAQMAAQAKKgMNAEKAgICA8AAgAa2ECw4A0gAgAPwQAGv8DwAaCwsAIADSACAB/BEACw==';

interface Slots {
  grow(size: number): void;
  clear(first: number, count: number): void;
}

/** All translated code with the same key. The key names everything that it depends on. */
interface Code {
  key: bigint;
  /** The file that it is from, if other containers can have the same one, and its name for `Translations`. */
  file?: FileCode;
  name: string;
  /** The translations of the file that are in the table, or do not work. */
  shared: Set<Translation>;
  /** The newest one when the program has mapped the file. */
  latest: Translation | undefined;
  /** How often the emulator has asked for an address in vain, and what nobody was told about yet. */
  asked: Map<number, number>;
  wanted: Set<number>;
}

/** Which code is at some addresses. */
interface Mapping {
  start: number;
  end: number;
  code: Code;
  /** False for what is left from the last program. */
  isCurrent: boolean;
}

export interface JitCounts {
  /** New modules, the regions in them, and their size. */
  modules: number;
  regions: number;
  bytes: number;
  /** Milliseconds for compiling. */
  time: number;
  /** Modules from the library. */
  reused: number;
  /** Regions from the translator outside of all programs. */
  shared: number;
}

export const noCounts = (): JitCounts => ({ modules: 0, regions: 0, bytes: 0, time: 0, reused: 0, shared: 0 });

/**
 * What the emulator tells about a file: its identity, its device and node, the length of its
 * path, and the path.
 */
const PATH_LENGTH_AT = 48;
const PATH_AT = 52;
const MAX_PATH = 204;

/** After asking in vain so often, it is time to see whether somebody should be told. */
const ASKED_OFTEN = 256;

const decoder = new TextDecoder();

const slotOf = (address: number) => (address >>> 2) & (SLOTS - 1);

let slotsModule: WebAssembly.Module | undefined;

/** What the imports of the emulator and of its modules come from. */
export interface JitOptions {
  memory: WebAssembly.Memory;
  shared: WebAssembly.Memory;
  library: CodeLibrary;
  /** What the translator outside of all programs has made, by the names of the code. */
  translations?: ReadonlyMap<string, readonly Translation[]>;
  /** Called now and then while a program runs, when `takeWanted` has something. */
  onWanted?(): void;
  /** Called with every new module that is in the library now. */
  onAdded?(module: WebAssembly.Module): void;
  /** Called when a module does not work. */
  onError(text: string): void;
  /** For --trace-jit. */
  onInstall?(regions: Uint32Array, bytes: number, ms: number): void;
}

export class Jit {
  readonly #options: JitOptions;
  #table!: WebAssembly.Table;
  #slots!: Slots;
  #imports!: WebAssembly.Imports;
  /** The address of the region in each slot, or 0. */
  readonly #regions = new Uint32Array(SLOTS);
  /** Functions that lost their slot to another region. */
  readonly #displaced = new Map<number, unknown>();
  /** The regions for code that is not from a file. Nobody else can use them. */
  readonly #own = new Set<number>();
  readonly #ownCode = newCode(0n);
  #mappings: Mapping[] = [];
  /** The processor that the program was made for. */
  #machine = 0;
  #counts = noCounts();
  #askedInVain = 0;

  constructor(options: JitOptions) {
    this.#options = options;
  }

  /** The imports of the emulator, under `jit`. */
  readonly imports = {
    install: (address: number, length: number): number => this.#install(address >>> 0, length),
    map: (start: number, length: number, key: bigint, file?: number, offset?: bigint, memoryMode?: number): void =>
      this.#map(start >>> 0, length >>> 0, key, file, offset, memoryMode),
    find: (address: number): number => (this.#find(address >>> 0) ? 1 : 0),
  };

  /** Connects the emulator, once it exists. */
  attach(emulator: WebAssembly.Exports): void {
    const { memory, shared } = this.#options;
    const table = Object.values(emulator).find((value) => value instanceof WebAssembly.Table);
    if (!table) throw new Error('The emulator does not export its table');
    if (table.length > SLOT_BASE) throw new Error(`The emulator has more than ${SLOT_BASE} functions in its table`);
    this.#table = table;
    slotsModule ??= new WebAssembly.Module(decodeBase64(SLOTS_MODULE));
    this.#slots = new WebAssembly.Instance(slotsModule, { env: { memory, table } }).exports as unknown as Slots;
    this.#slots.grow(SLOT_BASE + SLOTS);
    // V8 only notices that another thread has made a memory larger when it calls JavaScript.
    const refresh = (): void => {};
    // Where the emulator says what the program may do with each page. It differs between emulators, but
    // they share this code.
    const pages = (emulator.pages as () => number)();
    this.#imports = { env: { memory, shared, table, refresh, pages, far: 0 }, emulator };
  }

  /**
   * A process can get its table for far addresses later than its emulator. The next program in this worker, also after
   * `execve`, can have it somewhere else. The address is a constant in translated code, so all code for the last table
   * has to go then.
   */
  #lookForTable(): void {
    const env = this.#imports.env as Record<string, WebAssembly.ImportValue>;
    const table = new DataView(this.#options.memory.buffer).getUint32(TABLE_AT, true);
    if (table === 0 || table === env.far) return;
    if (env.far !== 0) {
      this.#takeOut(0, 2 ** 32);
      for (const { code } of this.#mappings) code.shared.clear();
    }
    env.far = table;
  }

  /** What happened since the last time. */
  takeCounts(): JitCounts {
    const counts = this.#counts;
    this.#counts = noCounts();
    return counts;
  }

  /**
   * The addresses that the emulator has asked for in vain since the last time. If the program is over, also
   * with empty lists the code where it had everything from the translator outside, because that is still in use.
   */
  takeWanted(isOver = false): Wanted[] {
    const all: Wanted[] = [];
    const current = this.#mappings.filter(({ isCurrent }) => isCurrent);
    for (const { file, name, asked, wanted, shared } of new Set(current.map(({ code }) => code))) {
      if (!file || !(wanted.size || (isOver && shared.size))) continue;
      const isHot = (address: number) => asked.get(address)! > 1;
      const addresses = [...wanted];
      wanted.clear();
      all.push({
        ...file,
        had: this.#translationsOf(name).length,
        warm: Uint32Array.from(addresses.filter((address) => !isHot(address))),
        hot: Uint32Array.from(addresses.filter(isHot)),
      });
    }
    return all;
  }

  /**
   * A program begins, or a thread of it. The kernel says for which processor it is. For another one, the
   * same file is other code.
   */
  begin(machine: number): void {
    if (machine === this.#machine) return;
    this.#machine = machine;
    this.#takeOut(0, 2 ** 32);
    this.#mappings = [];
  }

  /** The program has ended. Keeps what the next one may be able to use. */
  end(): void {
    for (const address of this.#own) this.#remove(address);
    this.#mappings = this.#mappings.filter(({ code }) => code !== this.#ownCode);
    for (const mapping of this.#mappings) mapping.isCurrent = false;
  }

  // --- Filling slots ----------------------------------------------------------------

  #install(address: number, length: number): number {
    const bytes = copy(new Uint8Array(this.#options.memory.buffer, address, length));
    try {
      const regions = readRegions(bytes);
      const code = this.#codeAt(regions[0]) ?? this.#ownCode;
      const start = performance.now();
      const module = new WebAssembly.Module(bytes);
      this.#place(module, regions);
      const ms = performance.now() - start;
      this.#counts.modules++;
      this.#counts.regions += regions.length;
      this.#counts.bytes += length;
      this.#counts.time += ms;
      this.#options.onInstall?.(regions, length, ms);
      if (code === this.#ownCode) for (const region of regions) this.#own.add(region);
      else if (this.#options.library.add(code.key, bytes, regions)) this.#options.onAdded?.(module);
      return 0;
    } catch (error) {
      this.#options.onError(`The emulator made a module that does not work: ${(error as Error).message}`);
      return 1;
    }
  }

  /**
   * Puts the functions of a module in their slots. The module does it itself. If two of its
   * regions have the same slot, it exports one of them under its address. With `keeps`, a region
   * that is there already stays.
   */
  #place(module: WebAssembly.Module, regions: Uint32Array, keeps = false): void {
    this.#lookForTable();
    const kept: [address: number, region: unknown][] = [];
    for (const address of regions) {
      if (keeps && this.#regions[slotOf(address)] === address) kept.push([address, this.#table.get(SLOT_BASE + slotOf(address))]);
      this.#makeRoom(address);
    }
    const { exports } = new WebAssembly.Instance(module, this.#imports);
    const others = new Map(Object.entries(exports).map(([address, region]) => [parseInt(address, 16), region]));
    for (const address of regions) if (!others.has(address)) this.#regions[slotOf(address)] = address;
    for (const [address, region] of others) this.#displaced.set(address, region);
    for (const [address, region] of kept) this.#put(address, region);
  }

  #put(address: number, region: unknown): void {
    this.#makeRoom(address);
    this.#table.set(SLOT_BASE + slotOf(address), region);
    this.#regions[slotOf(address)] = address;
  }

  /** Keeps the function that is in a region's slot, if it is another one. */
  #makeRoom(address: number): void {
    const slot = slotOf(address);
    const other = this.#regions[slot];
    if (other && other !== address) this.#displaced.set(other, this.#table.get(SLOT_BASE + slot));
    this.#displaced.delete(address);
  }

  /** Puts a region in its slot that this thread or somebody else has translated. */
  #find(address: number): boolean {
    // The emulator only asks after it has tried, so this region is for code that has changed.
    if (this.#regions[slotOf(address)] === address) return false;
    const displaced = this.#displaced.get(address);
    if (displaced) {
      this.#put(address, displaced);
      return true;
    }
    const code = this.#codeAt(address);
    if (!code || code === this.#ownCode) return false;
    if (this.#useTranslation(code, address)) return true;
    const found = this.#options.library.find(code.key, address);
    if (!found) {
      this.#want(code, address);
      return false;
    }
    const bytes = copy(found);
    // What this thread has can be newer.
    this.#place(new WebAssembly.Module(bytes), readRegions(bytes), true);
    this.#counts.reused++;
    return true;
  }

  /**
   * Nobody has this code. The emulator asks when it reaches an address for the second time, and
   * once more when it has reached it often.
   */
  #want(code: Code, address: number): void {
    const count = (code.asked.get(address) ?? 0) + 1;
    if (!code.file || count > 2) return;
    code.asked.set(address, count);
    code.wanted.add(address);
    if (++this.#askedInVain % ASKED_OFTEN === 0) this.#options.onWanted?.();
  }

  #translationsOf(name: string): readonly Translation[] {
    return this.#options.translations?.get(name) ?? [];
  }

  /** Puts a module in place that the translator outside of all programs has made, if one has this address. */
  #useTranslation(code: Code, address: number): boolean {
    // The newest one knows more about what programs do.
    const translation = this.#translationsOf(code.name).findLast((one) => !code.shared.has(one) && includes(one.regions, address));
    if (!translation) return false;
    code.shared.add(translation);
    try {
      this.#place(translation.module, translation.regions, true);
    } catch (error) {
      // The program translates its code itself then.
      this.#options.onError(`The shared code for ${code.file!.path} does not work: ${(error as Error).message}`);
      return false;
    }
    this.#counts.shared += translation.regions.length;
    return true;
  }

  // --- What is where -----------------------------------------------------------------

  #codeAt(address: number): Code | undefined {
    for (const { isCurrent, start, end, code } of this.#mappings) {
      if (isCurrent && start <= address && address < end) return code;
    }
    return undefined;
  }

  #map(start: number, length: number, key: bigint, file = 0, offset = 0n, memoryMode = 0): void {
    this.#lookForTable();
    const end = start + length;
    const known = this.#mappings.find((mapping) => mapping.code.key === key && mapping.start === start && mapping.end === end);
    if (known) {
      known.isCurrent = true;
      return this.#lookForNews(known.code);
    }
    const code = key === 0n
      ? this.#ownCode
      : (this.#mappings.find((mapping) => mapping.code.key === key)?.code ??
        newCode(key, this.#readFile(file >>> 0, { start, length, offset: Number(offset), memoryMode })));
    const mappings: Mapping[] = [];
    for (const mapping of this.#mappings) {
      if (mapping.end <= start || end <= mapping.start) {
        mappings.push(mapping);
        continue;
      }
      if (mapping.code !== code) {
        this.#takeOut(Math.max(start, mapping.start), Math.min(end, mapping.end));
        // Those that are missing now can come back with their modules.
        mapping.code.shared.clear();
      }
      // What is left of it, in front and behind.
      if (mapping.start < start) mappings.push({ ...mapping, end: start });
      if (end < mapping.end) mappings.push({ ...mapping, start: end });
    }
    mappings.push({ start, end, code, isCurrent: true });
    this.#mappings = mappings;
    this.#lookForNews(code);
  }

  /** What the program still looks for with a new translation of its file is news. */
  #lookForNews(code: Code): void {
    const latest = this.#translationsOf(code.name).at(-1);
    if (code.latest !== latest) code.asked.clear();
    code.latest = latest;
  }

  /**
   * Reads what the emulator knows about a file from an image. It is in the memory of the program,
   * which can change it. So this is only good for looking something up, and for hints.
   */
  #readFile(at: number, where: Omit<FileCode, 'machine' | 'identity' | 'path'>): FileCode | undefined {
    const { memory } = this.#options;
    if (!at || at % 8 || at + PATH_AT + MAX_PATH > memory.buffer.byteLength || !isFromImage(memory, at)) return undefined;
    const [length] = new Uint32Array(memory.buffer, at + PATH_LENGTH_AT, 1);
    const path = decoder.decode(new Uint8Array(memory.buffer, at + PATH_AT, Math.min(length, MAX_PATH)).slice());
    return { ...where, machine: this.#machine, identity: readIdentity(memory, at), path };
  }

  /** Takes out all regions between two addresses. */
  #takeOut(start: number, end: number): void {
    for (const address of this.#displaced.keys()) if (start <= address && address < end) this.#remove(address);
    const count = Math.min(SLOTS, Math.ceil((end - start) / 4) + 1);
    for (let i = 0, slot = slotOf(start); i < count; i++, slot = (slot + 1) % SLOTS) {
      const address = this.#regions[slot];
      if (address && start <= address && address < end) this.#remove(address);
    }
  }

  /** Takes one region out. */
  #remove(address: number): void {
    this.#displaced.delete(address);
    this.#own.delete(address);
    const slot = slotOf(address);
    if (this.#regions[slot] !== address) return;
    this.#slots.clear(SLOT_BASE + slot, 1);
    this.#regions[slot] = 0;
  }
}

const newCode = (key: bigint, file?: FileCode): Code => ({
  key,
  file,
  name: file ? nameOf(file) : '',
  shared: new Set(),
  latest: undefined,
  asked: new Map(),
  wanted: new Set(),
});

/** Are the regions, which are sorted, one for this address? */
function includes(regions: Uint32Array, address: number): boolean {
  let [first, last] = [0, regions.length];
  while (first < last) {
    const middle = (first + last) >>> 1;
    if (regions[middle] < address) first = middle + 1;
    else last = middle;
  }
  return regions[first] === address;
}

/**
 * Where modules are while the browser compiles them. It keeps a copy of its own. While a program runs, a
 * worker hardly ever collects garbage, so a new buffer for each module would stay until the program ends.
 */
let buffer = new Uint8Array(64 << 10);

/** Copies a module out of shared memory, because not every browser compiles from there. It is right until the next call. */
function copy(module: Uint8Array): Uint8Array<ArrayBuffer> {
  // Few modules are larger than that.
  const to = module.length <= buffer.length ? buffer.subarray(0, module.length) : new Uint8Array(module.length);
  to.set(module);
  return to;
}

const REGIONS = 'regions';

/** Reads the custom section `regions`, which has to be the first one of the module. */
export function readRegions(bytes: Uint8Array): Uint32Array {
  let at = 8;
  const number = () => {
    let value = 0;
    for (let shift = 0; ; shift += 7) {
      const byte = bytes[at++];
      value |= (byte & 0x7f) << shift;
      if (byte < 0x80) return value >>> 0;
    }
  };
  const isCustom = bytes[at++] === 0;
  const end = number() + at;
  const nameLength = number();
  const name = String.fromCharCode(...bytes.subarray(at, at + nameLength));
  at += nameLength;
  if (!isCustom || name !== REGIONS) throw new Error('it does not begin with a section `regions`');
  const regions = new Uint32Array(bytes.slice(at, end).buffer);
  if (!regions.length) throw new Error('it has no regions');
  return regions;
}
