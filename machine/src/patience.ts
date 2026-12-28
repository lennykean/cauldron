// Waiting for a browser that gives no wasm memory. It gives one tab about 120, and those of stopped workers come back a
// little later. Those of a page that ended without a farewell take two seconds or more, see farewell.ts.

/** How long to wait, in milliseconds. After 98 programs in a hurry, Chrome took 8 s until it gave the next memory. */
export const BROWSER_PATIENCE = 20_000;
/** How often to have the browser collect garbage meanwhile. That takes some milliseconds. */
export const COLLECT_EVERY = 500;
/** What people see meanwhile, in the row of a container. */
export const BROWSER_TIDIES = 'the browser is still tidying up';
/** If it has given none in that time, it hardly ever does. This is what a single program says. The page says what helps, once. */
export const NO_MEMORY = 'the browser gives this tab no more memory';
/** The same at the start of the page, where there is nobody else to say what helps. */
export const NO_START = `${NO_MEMORY}. Close the tab, and open Cauldron in a new one`;

/** What to say about an error at the start. For people, this one needs no list of functions. */
export const troubleOf = (error: Error): string => (error.message === NO_START ? NO_START : (error.stack ?? String(error)));

/** `WebAssembly.Memory(): could not allocate memory`, and `instantiate(): Out of memory: Cannot allocate Wasm memory`. */
const isAboutMemory = (error: unknown): boolean => error instanceof RangeError || /allocate/i.test(String(error));

/** At the start of the page: creates memories, or instances with their own. If the browser has no room, this tries again, and `free` has it collect garbage. */
export async function patiently<T>(create: () => T | Promise<T>, free: () => void): Promise<T> {
  const since = performance.now();
  for (let collected = since; ; await new Promise((resolve) => setTimeout(resolve, 20))) {
    try {
      return await create();
    } catch (error) {
      if (!isAboutMemory(error)) throw error;
      const now = performance.now();
      if (now - since > BROWSER_PATIENCE) throw new Error(NO_START, { cause: error });
      if (now - collected < COLLECT_EVERY) continue;
      collected = now;
      free();
    }
  }
}

/**
 * Has Chrome collect the shared memories that this thread has dropped. V8 does not count those, so it sees no reason to
 * look for them. Buffers that are not shared do count, and Chrome only gives them RAM where somebody writes. With one of
 * more than 2 GB, V8 collects at once, which takes a few milliseconds. Many small ones are not enough in most cases. The
 * buffer is given back right after that. Otherwise it stays until the next collection, and on Linux it counts for the
 * limit in room.ts.
 *
 * **When the page is nearly full, this must not take the last of the room, not even for a moment.** If anything else in the
 * page needs memory just then, the tab can end. So then it asks for more than there ever is: Chrome gives no buffer above
 * 16 GB, and says so before it takes anything. V8 collects several times before it accepts that. But it also throws away
 * what its first compiler has made, for all workers, and the next program needs 200 ms more.
 */
export function collectMemories(isTight: boolean): void {
  try {
    new ArrayBuffer(isTight ? 31 * 2 ** 30 : 3 * 2 ** 30).transfer(0);
  } catch {}
}
