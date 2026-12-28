// What a page and the machine do together in the moment when somebody closes the page or loads it again.
//
// A browser gives one tab about 120 wasm memories. When a page goes away, it ends all of its workers, but one that
// sleeps in `Atomics.wait` does not notice. The browser ends it by force after two seconds, and sometimes never gives
// its memory back until the tab is closed. So after a few reloads with many programs, nothing could start. A worker
// that is awake ends at once, and so do its memories. So the page wakes all of them, and waits for that.
//
// A page may not sleep, and messages would have to pass the engine's thread, which can be busy. So this is in shared memory.

const STATE = 0;
const NOBODY = 0;
const LISTENS = 1;
const WANTED = 2;
const DONE = 3;

/** How long a page waits at most, in milliseconds. Nobody should notice it. A program that only computes does not hear this. */
const PATIENCE = 300;

export type Farewell = SharedArrayBuffer;

export const createFarewell = (): Farewell => new SharedArrayBuffer(4);

/** For the page, in its last moment. Returns when all workers are awake. */
export function sayFarewell(farewell: Farewell): void {
  const state = new Int32Array(farewell);
  // Without a machine there is nobody to wait for.
  if (Atomics.compareExchange(state, STATE, LISTENS, WANTED) !== LISTENS) return;
  Atomics.notify(state, STATE);
  for (const end = performance.now() + PATIENCE; performance.now() < end && Atomics.load(state, STATE) !== DONE; );
}

/** For the kernel thread. Calls `wake` when the page goes away. */
export async function awaitFarewell(farewell: Farewell, wake: () => Promise<void>): Promise<void> {
  const state = new Int32Array(farewell);
  if (Atomics.compareExchange(state, STATE, NOBODY, LISTENS) !== NOBODY) return;
  const wait = Atomics.waitAsync(state, STATE, LISTENS);
  if (wait.async) await wait.value;
  try {
    await wake();
  } finally {
    Atomics.store(state, STATE, DONE);
  }
}
