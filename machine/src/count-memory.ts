// How much memory a process uses. Only the kernel thread has the memories of all processes, so it counts, without
// waking anybody: the emulator's tables are at fixed places in there, see cpu/crates/linux/src/layout.rs.
//
// Looking costs memory. A browser gives RAM to a page as soon as somebody reads it, and programs reserve much more
// than they ever use. So this only looks where the emulator says that something may have been written, and makes larger
// and larger steps where it only finds zeros. A program could write nonsense into the tables. Then the numbers are
// wrong, and nothing else.

/** In bytes. The first eight are as `host.counted` wants them, see docs/machine.md. */
export interface MemoryUse {
  size: number;
  resident: number;
  files: number;
  shared: number;
  code: number;
  libraries: number;
  data: number;
  stack: number;
  /** What the browser needs for the process: also the emulator, and what the program has given back, which no browser takes. */
  own: number;
}

const PAGE = 4096;
/** The addresses in page 0 with the emulator's place, and with that of the bits for used pages. */
const PLACE = 16;
const USED_PLACE = 24;
/** The same for pages that the emulator has cleared. */
const CLEARED_PLACE = 28;
/** One bit for each page of 4 GB. */
const BITS = 2 ** 32 / PAGE / 8;
/** The table of mappings, behind the beginning of the emulator. */
const TABLE = 0x48_0000;
const MOST_MAPPINGS = 65_530;
/** `Mapping`: start, end, offset (8), file (2), uses (2), protection, kind, flags (2). */
const ENTRY = 24;
const SHARED_WINDOW = 0xc000_0000;

const WRITE = 2;
const EXECUTE = 4;
/** `Kind`: only those that count in a way of their own. */
const SHARED = 1;
const STACK = 3;
const EMULATOR = 7;
/** The flags of a mapping. */
const IS_STACK = 1;
const WAS_WRITABLE = 8;
/** The program itself. Libraries and the loader have higher numbers. */
const PROGRAM_FILE = 1;

/** Linux gives a program this much at once, and counts a stack only as far as it has grown. */
const SMALLEST_STACK = 132 << 10;

/** After so many pages of zeros, the next step is larger. */
const ENOUGH = 16;
const FIRST_STEP = 64;
const LONGEST_STEP = 4096;
/** So many words of zeros are looked at for one count, about 5 ms. Then every page that may have been written counts. */
const MOST_ZEROS = 4 << 20;

/** From one word to the next, when a few are enough. */
const SAMPLE_STEP = 61;

/** Counts the pages of a memory with something in them. */
export class Pages {
  readonly #words: Uint32Array;
  readonly #count: number;
  readonly #used: number;
  #left = MOST_ZEROS;

  /** `used` is the address of one bit for each page, or 0 if nobody knows. */
  constructor({ buffer }: WebAssembly.Memory, used = 0) {
    this.#words = new Uint32Array(buffer);
    this.#count = buffer.byteLength / PAGE;
    this.#used = used / 4;
  }

  /** Between two addresses, in bytes. Stacks fill from the top. */
  sizeOf(start: number, end: number, fromTop = false): number {
    const first = Math.floor(start / PAGE);
    const last = Math.min(Math.ceil(end / PAGE), this.#count) - 1;
    const direction = fromTop ? -1 : 1;
    let found = 0;
    for (let page = fromTop ? last : first, empty = 0, step = FIRST_STEP; page >= first && page <= last; page += direction) {
      if (this.#used) {
        const word = this.#words[this.#used + (page >>> 5)];
        if (word === 0) {
          page = fromTop ? (page & ~31) : (page | 31);
          continue;
        }
        if ((word & (1 << (page & 31))) === 0) continue;
      }
      if (this.#hasContents(page)) {
        found++;
        empty = 0;
        step = FIRST_STEP;
      } else if (++empty >= ENOUGH) {
        page += direction * step;
        step = Math.min(2 * step, LONGEST_STEP);
        // One empty page is enough from here on.
        empty = ENOUGH - 1;
      }
    }
    return found * PAGE;
  }

  /** The pages in which something could be, without looking. */
  usedOf(start: number, end: number): number {
    let found = 0;
    for (let page = Math.floor(start / PAGE); page < Math.min(end / PAGE, this.#count); page++) if (this.#mayBeUsed(page)) found++;
    return found * PAGE;
  }

  /** Those that were cleared, and have nothing in them again. `cleared` is the address of one bit for each page. */
  emptyOf(cleared: number): number {
    let found = 0;
    for (let page = 0; page < this.#count; page += 32) {
      for (let bits = this.#words[cleared / 4 + page / 32]; bits; bits &= bits - 1) {
        const one = page + 31 - Math.clz32(bits & -bits);
        if (!this.#mayBeUsed(one) || this.#looksEmpty(one)) found++;
      }
    }
    return found * PAGE;
  }

  /** Reads only a few words. That is enough for an estimate. */
  #looksEmpty(page: number): boolean {
    const start = page * (PAGE / 4);
    for (let index = start; index < start + PAGE / 4; index += SAMPLE_STEP) if (this.#words[index]) return false;
    return true;
  }

  #mayBeUsed(page: number): boolean {
    return !this.#used || (this.#words[this.#used + (page >>> 5)] & (1 << (page & 31))) !== 0;
  }

  #hasContents(page: number): boolean {
    if (this.#left <= 0) return true;
    const start = page * (PAGE / 4);
    const end = start + PAGE / 4;
    let index = start;
    while (index < end && !this.#words[index]) index++;
    this.#left -= index - start;
    return index < end;
  }
}

/** For a process with an emulator. `shared` is the memory that its container shares. */
export function countEmulated(memory: WebAssembly.Memory, shared: WebAssembly.Memory | undefined): MemoryUse {
  const view = new DataView(memory.buffer);
  const table = view.getUint32(PLACE, true) + TABLE;
  const pages = new Pages(memory, view.getUint32(USED_PLACE, true));
  const others = shared && new Pages(shared);
  const use: MemoryUse = { size: 0, resident: 0, files: 0, shared: 0, code: 0, libraries: 0, data: 0, stack: 0, own: 0 };
  let done = 0;
  for (let at = table; at < table + MOST_MAPPINGS * ENTRY && at + ENTRY <= view.byteLength; at += ENTRY) {
    const start = view.getUint32(at, true);
    const end = view.getUint32(at + 4, true);
    // They are in order, and the first empty one is the end. While somebody changes them, one can be there twice.
    if (end <= start || start < done) break;
    const file = view.getUint16(at + 16, true);
    const protection = view.getUint8(at + 20);
    const kind = view.getUint8(at + 21);
    const flags = view.getUint16(at + 22, true);
    use.own += pages.sizeOf(done, start);
    done = end;
    if (kind === EMULATOR) {
      use.own += pages.sizeOf(start, end);
      continue;
    }
    const length = end - start;
    if (kind !== STACK) use.size += length;
    if (kind === SHARED) {
      const found = others?.sizeOf(start - SHARED_WINDOW, end - SHARED_WINDOW) ?? 0;
      use.shared += found;
      use.resident += found;
      continue;
    }
    const isStack = kind === STACK;
    // What was read from a file is there as a whole.
    const isUnchanged = file !== 0 && !(flags & WAS_WRITABLE);
    const found = isUnchanged ? pages.usedOf(start, end) : pages.sizeOf(start, end, isStack || (flags & IS_STACK) !== 0);
    use.resident += found;
    use.own += found;
    if (isUnchanged) use.files += found;
    if (isStack) use.stack = Math.max(found, SMALLEST_STACK);
    else if (protection & WRITE) use.data += length;
    else if (protection & EXECUTE) use[file === PROGRAM_FILE ? 'code' : 'libraries'] += length;
  }
  use.size += use.stack;
  use.own += pages.sizeOf(done, Math.min(view.byteLength, SHARED_WINDOW));
  return use;
}

/**
 * How many bytes a process with an emulator has given back, but the browser has not: it keeps RAM for a page that is
 * empty again until the whole memory goes.
 */
export function countWasted(memory: WebAssembly.Memory): number {
  const view = new DataView(memory.buffer);
  return new Pages(memory, view.getUint32(USED_PLACE, true)).emptyOf(view.getUint32(CLEARED_PLACE, true));
}

/** For a copy in a new memory, where the empty pages have no RAM. */
export function forgetWasted({ buffer }: WebAssembly.Memory): void {
  const cleared = new DataView(buffer).getUint32(CLEARED_PLACE, true);
  // A program can write there.
  if (cleared && cleared + BITS <= buffer.byteLength) new Uint8Array(buffer, cleared, BITS).fill(0);
}

/** For a program in wasm. Nobody knows what it does with its memory, so all of it counts as data. */
export function countWasm(memory: WebAssembly.Memory): MemoryUse {
  const size = memory.buffer.byteLength;
  const resident = new Pages(memory).sizeOf(0, size);
  return { size, resident, files: 0, shared: 0, code: 0, libraries: 0, data: size, stack: 0, own: resident };
}
