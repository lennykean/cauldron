// The memory between porter.ts, which writes into it, and door.ts, which reads.

/** The numbers at its beginning. How many bytes have been written and read altogether, modulo 2^32. */
export const WRITTEN = 0;
export const READ = 1;
export const IS_CLOSED = 2;
/** How many bytes there are at TEXT: why there is no program. */
export const REASON = 3;
export const RING_HEADER = 1024;
export const RING_SIZE = 1 << 22;
/** In bytes from the beginning. */
export const TEXT = 32;
