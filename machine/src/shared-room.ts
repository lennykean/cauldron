// How much room is left on Cauldron's disk, for the workers that write to it without the kernel: those for images,
// and the one that keeps translated programs. The kernel counts what programs write. The disk worker brings both
// together whenever it writes something.

const BLOCK = 4096;
const LEFT = 0;
const TAKEN = 1;
const MAX_BLOCKS = 2 ** 31 - 1;

/** In blocks. It can go to other threads. */
export type SharedRoom = Int32Array<SharedArrayBuffer>;

/** Until somebody has measured, there is no limit. */
export function createRoom(): SharedRoom {
  const room = new Int32Array(new SharedArrayBuffer(8));
  room[LEFT] = MAX_BLOCKS;
  return room;
}

const toBlocks = (bytes: number): number => Math.ceil(bytes / BLOCK);

/** For the disk worker. */
export const setLeft = (room: SharedRoom, bytes: number): void =>
  void Atomics.store(room, LEFT, Math.min(MAX_BLOCKS, Math.floor(bytes / BLOCK)));

/** What was written since the last time, in blocks. It is negative if more was deleted. */
export const takenSince = (room: SharedRoom): number => Atomics.exchange(room, TAKEN, 0);

export const isLeft = (room: SharedRoom, bytes: number): boolean => Atomics.load(room, LEFT) >= toBlocks(bytes);

/** On large disks a deletion can otherwise wrap the signed count below zero. */
function take(room: SharedRoom, blocks: number): boolean {
  for (;;) {
    const before = Atomics.load(room, LEFT);
    if (before < blocks) return false;
    const after = Math.min(MAX_BLOCKS, before - blocks);
    if (Atomics.compareExchange(room, LEFT, before, after) === before) break;
  }
  Atomics.add(room, TAKEN, blocks);
  return true;
}

/** Counts what was deleted. */
export function giveBack(room: SharedRoom, bytes: number): void {
  take(room, -toBlocks(bytes));
}

/** Counts a file that grows. Returns whether there is room for what comes next. */
export class GrowingFile {
  readonly #room: SharedRoom | undefined;
  #size = 0;

  constructor(room: SharedRoom | undefined) {
    this.#room = room;
  }

  take(bytes: number): boolean {
    if (!this.#room) return true;
    const blocks = toBlocks(this.#size + bytes) - toBlocks(this.#size);
    if (!take(this.#room, blocks)) return false;
    this.#size += bytes;
    return true;
  }

  /** It was not worth keeping. */
  drop(): void {
    if (this.#room) giveBack(this.#room, this.#size);
    this.#size = 0;
  }
}
