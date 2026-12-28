// How large the memories of all programs may be together.
//
// Chromium on Linux has a limit for each page: 8, 16 or 32 GB, by the RAM of the PC. It counts how large the memories
// are, not what is used of them. When it is reached, the browser finds no memory for itself either, and the whole tab
// ends, with all containers. So programs have to hear that there is no more before that.
//
// The numbers are in one list with the counts of threads, because all workers have that. The pool sets the limit, and
// counts the memories that it creates and gives up. Workers count what they add, before the memory grows.

/** What wasm counts in. This is here once more, because the page reads this file, and does not need the kernel. */
const PAGE = 2 ** 16;

const ROOM_WORDS = 4;
/**
 * The list for so many memories: how many threads run in each one, by how much each one is about to grow, and the
 * numbers of the room.
 */
export const createCounts = (memories: number): Int32Array =>
  new Int32Array(new SharedArrayBuffer(4 * (2 * memories + ROOM_WORDS)));
/**
 * How large all memories are and how large they may be, in units of 64 KB, how often the pool has made room, and how
 * often it had none.
 */
const [TAKEN, ALLOWED, MADE, NONE] = [0, 1, 2, 3];

/** How long the pool may take to give up memories, in milliseconds. */
const PATIENCE = 2000;
/** The browser takes some seconds to free them. So often to try again after that, and how long to wait each time. */
const ATTEMPTS = 20;
const DELAY = 100;
/** How often the pool tries to count while others do. */
const MEASUREMENTS = 10;
/** Once somebody has waited in vain, they hear at once for so long that there is nothing. Many programs ask again and again. */
const HOPELESS = 10_000;

export class Room {
  readonly #words: Int32Array;
  /** By how much each memory is about to grow. See `Room.measure`. */
  readonly #growing: Int32Array;
  readonly #ask: (missing: number, isRefused: boolean) => void;
  /** The browser has refused the last attempt, although there should have been room. */
  #isRefused = false;
  /** Until then, waiting is hopeless. */
  #noWaitUntil = 0;

  /** `ask` tells the pool how many bytes somebody needs, and whether the browser has refused them. */
  constructor(threads: Int32Array, ask: (missing: number, isRefused: boolean) => void = () => {}) {
    this.#words = threads.subarray(threads.length - ROOM_WORDS);
    this.#growing = threads.subarray((threads.length - ROOM_WORDS) / 2, threads.length - ROOM_WORDS);
    this.#ask = ask;
  }

  /** How large all memories are together, in units of 64 KB. */
  get taken(): number {
    return Atomics.load(this.#words, TAKEN);
  }

  /** 0 if there is no limit. */
  get allowed(): number {
    return Atomics.load(this.#words, ALLOWED);
  }

  set allowed(pages: number) {
    Atomics.store(this.#words, ALLOWED, pages);
  }

  /** Counts a memory that somebody has created, or one that is gone if `pages` is negative. */
  add(pages: number): void {
    Atomics.add(this.#words, TAKEN, pages);
  }

  /** By how much a memory is about to grow. A worker that was stopped may have gone on a little. */
  growthOf(id: number): number {
    return Math.max(Atomics.load(this.#growing, id), 0);
  }

  /** A new memory has this number now. Whoever was stopped while the last one grew has left something behind. */
  isNew(id: number): void {
    Atomics.store(this.#growing, id, 0);
  }

  /**
   * Counts all memories again. `measure` adds up their sizes, and what each one is about to grow by. If somebody else
   * counts meanwhile, that may or may not be in the sum, so this tries again. The result can be too high until the next
   * time. Too low could end the tab. That only happens if one worker takes back exactly as much as another one adds
   * while this measures, because the count is the same then, and also only until the next time.
   */
  measure(measure: () => number): void {
    for (let attempt = 0; attempt < MEASUREMENTS; attempt++) {
      const { taken } = this;
      const size = measure();
      if (Atomics.compareExchange(this.#words, TAKEN, taken, size) === taken) return;
    }
  }

  /** The browser has no more. Whoever waits hears that asking again is useless. */
  hasNone(): void {
    Atomics.add(this.#words, NONE, 1);
  }

  /** The pool has given up what nobody needs. Whoever waits tries again. */
  hasMore(): void {
    Atomics.add(this.#words, MADE, 1);
    Atomics.notify(this.#words, MADE);
  }

  /**
   * Makes the memory with this number at least as large as `needed`, or better `good`, in units of 64 KB. If there is no
   * room, this waits for the pool. So it cannot be called on the thread of the pool. Returns false if there still is none.
   */
  enlarge(memory: WebAssembly.Memory, id: number, needed: number, good = needed): boolean {
    let refusals = 0;
    let isAnswered = true;
    for (let attempt = 0; ; attempt++) {
      const count = Atomics.load(this.#words, MADE);
      if (this.#tryToEnlarge(memory, id, good) || this.#tryToEnlarge(memory, id, needed)) return true;
      if (performance.now() < this.#noWaitUntil) return false;
      if (attempt > ATTEMPTS) {
        this.#noWaitUntil = performance.now() + HOPELESS;
        return false;
      }
      // The pool had room, but others count in the same number, and have taken it first. It can only know from another
      // question that this was not enough.
      const asks: boolean = attempt === 0 || (isAnswered && Atomics.load(this.#words, NONE) === refusals);
      if (asks) {
        refusals = Atomics.load(this.#words, NONE);
        this.#ask(Math.max(needed - memory.grow(0), 0) * PAGE, this.#isRefused);
      }
      isAnswered = Atomics.wait(this.#words, MADE, count, asks ? PATIENCE : DELAY) !== 'timed-out';
    }
  }

  #tryToEnlarge(memory: WebAssembly.Memory, id: number, pages: number): boolean {
    // This is right even if another thread has just made it larger.
    const missing = pages - memory.grow(0);
    if (missing <= 0) return true;
    const { allowed } = this;
    // In this order, `measure` finds it in one place at least, whenever it looks.
    Atomics.add(this.#growing, id, missing);
    this.add(missing);
    this.#isRefused = false;
    try {
      if (!allowed || this.taken <= allowed) {
        memory.grow(missing);
        return true;
      }
      this.add(-missing);
    } catch {
      this.#isRefused = true;
      this.add(-missing);
    } finally {
      Atomics.sub(this.#growing, id, missing);
    }
    return false;
  }
}

/** A size in units of 64 KB. */
export const pagesFor = (bytes: number): number => Math.ceil(bytes / PAGE);

/** The limits that Chromium has on Linux, by the RAM of the PC: up to 16 GB, up to 32 GB, and more. */
const LIMITS = [8 * 2 ** 30, 16 * 2 ** 30, 32 * 2 ** 30] as const;

/** Whether the browser limits how large all memories of a page may be together. */
export const hasLimit = (system: string | undefined): boolean => system === 'Linux' || system === 'Chrome OS';

/**
 * How large all writable memories of a page may be together, or undefined if there is no limit. A browser only tells
 * its RAM roughly. But it gives no buffer that is as large as the limit, because the page already has something. So
 * `canHave` tries that: whether there would be room for so many bytes in one piece. What is refused changes nothing, so
 * this never fills the page.
 */
export function limitOf(system: string | undefined, canHave: (bytes: number) => boolean): number | undefined {
  if (!hasLimit(system)) return undefined;
  const [smallest, ...others] = LIMITS;
  let limit = smallest;
  for (const larger of others) {
    if (!canHave(limit)) break;
    limit = larger;
  }
  return limit;
}
