// Translated code that the programs of a container have in common.
//
// Every worker puts the modules that its emulator makes in here, and looks here
// before it translates anything. So the second `ls` begins with the code of the
// first one, and the threads of a program do not translate the same code twice.
//
// The library is shared memory, because a worker that runs a program receives no
// messages. It holds the bytes of the modules. The browser recognizes bytes that it
// has compiled before: that takes 5 µs instead of 30, in any worker. It also has an
// index of all regions, so that no worker has to keep one of its own.
//
// A hostile program can put anything in here, under any key. So no other container
// ever gets it.
//
// There are no locks. Records are only added: first at the end of the memory, then
// each of their regions at the front of a list. What is in a list never changes.

/** Where things are in the header, in 32-bit words. */
const END = 0;
const COUNT = 1;
const LISTS = 16;
/** A list holds the regions whose keys and addresses lead to the same number. */
const LIST_COUNT = 1 << 15;
const HEADER_SIZE = 4 * (LISTS + LIST_COUNT);

/**
 * A record: the length of the module, how many regions it has, the key. Then the regions, and
 * then the module's bytes.
 */
const RECORD_HEADER_SIZE = 16;
/** A region: the next one in its list, its address, its record, and the lower half of the key. */
const REGION_SIZE = 16;
/** Everything begins at a multiple of this many bytes. The number of such a place fits in 32 bits. */
const ALIGNMENT = 8;
const WORDS = ALIGNMENT / 4;

const STEP = 4 << 20;

/** The end of a list. Nothing is at this place. */
const NONE = 0;

export class CodeLibrary {
  readonly buffer: SharedArrayBuffer;
  /** This view always reaches to the end of the memory, also after it has grown. */
  readonly #words: Int32Array;

  /** Creates a library, or opens the one of another thread. */
  constructor(from: SharedArrayBuffer | { maxBytes: number }) {
    const isNew = !(from instanceof SharedArrayBuffer);
    this.buffer = isNew ? new SharedArrayBuffer(STEP, { maxByteLength: from.maxBytes }) : from;
    this.#words = new Int32Array(this.buffer);
    if (isNew) this.#words[END] = HEADER_SIZE / ALIGNMENT;
  }

  /** How many modules there are, and how many bytes they use. */
  get count(): number {
    return Atomics.load(this.#words, COUNT);
  }

  get bytes(): number {
    return Math.min(this.buffer.byteLength, Atomics.load(this.#words, END) * ALIGNMENT) - HEADER_SIZE;
  }

  /**
   * The module with the region for an address, in shared memory. If there are several, this is the newest
   * one: it knows more about what the program does.
   */
  find(key: bigint, address: number): Uint8Array | undefined {
    const words = this.#words;
    const [low, high] = halvesOf(key);
    for (let region = Atomics.load(words, listOf(low, address)); region !== NONE; region = words[region * WORDS]) {
      const at = region * WORDS;
      if (words[at + 1] !== (address | 0) || words[at + 3] !== low) continue;
      const record = words[at + 2];
      if (words[record * WORDS + 3] === high) return this.#moduleOf(record);
    }
    return undefined;
  }

  #moduleOf(record: number): Uint8Array {
    const [length, count] = [this.#words[record * WORDS], this.#words[record * WORDS + 1]];
    return new Uint8Array(this.buffer, record * ALIGNMENT + RECORD_HEADER_SIZE + REGION_SIZE * count, length);
  }

  /** Adds a module with its regions. Returns false if there is no room any more. */
  add(key: bigint, bytes: Uint8Array, regions: ArrayLike<number>): boolean {
    const before = RECORD_HEADER_SIZE + REGION_SIZE * regions.length;
    const size = Math.ceil((before + bytes.length) / ALIGNMENT);
    const words = this.#words;
    if ((Atomics.load(words, END) + size) * ALIGNMENT > this.buffer.maxByteLength) return false;
    const record = Atomics.add(words, END, size);
    if ((record + size) * ALIGNMENT > this.buffer.maxByteLength) return false;
    this.#growTo((record + size) * ALIGNMENT);
    const [low, high] = halvesOf(key);
    words.set([bytes.length, regions.length, low, high], record * WORDS);
    new Uint8Array(this.buffer, record * ALIGNMENT + before, bytes.length).set(bytes);
    for (let index = 0; index < regions.length; index++) {
      const region = record + (RECORD_HEADER_SIZE + REGION_SIZE * index) / ALIGNMENT;
      const at = region * WORDS;
      words[at + 1] = regions[index];
      words[at + 2] = record;
      words[at + 3] = low;
      const list = listOf(low, regions[index]);
      for (let first = Atomics.load(words, list), seen; ; first = seen) {
        words[at] = first;
        seen = Atomics.compareExchange(words, list, first, region);
        if (seen === first) break;
      }
    }
    Atomics.add(words, COUNT, 1);
    return true;
  }

  #growTo(end: number): void {
    while (this.buffer.byteLength < end) {
      const size = Math.min(Math.ceil(end / STEP) * STEP, this.buffer.maxByteLength);
      try {
        this.buffer.grow(size);
      } catch (error) {
        // Another thread has made it larger in the meantime.
        if (this.buffer.byteLength < size) throw error;
      }
    }
  }
}

/** The lower and the upper 32 bits of a key. */
const halvesOf = (key: bigint): [low: number, high: number] => [Number(BigInt.asIntN(32, key)), Number(BigInt.asIntN(32, key >> 32n))];

/** Regions that are close to each other are in lists that are close to each other. */
const listOf = (low: number, address: number): number => LISTS + ((Math.imul(low, 0x9e37_79b1) + (address >>> 2)) & (LIST_COUNT - 1));
