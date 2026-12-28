// In a private window, Chromium keeps the files of a page in memory, in the process of the whole browser. When one of
// them grows past 1 GB there, that process ends, and with it all windows and tabs (seen in Chrome and Brave 159). So a
// page has to find out where its files are, because no browser says it.
import type { FilesPlace } from '../types.ts';
import { whenClosed } from './host-browser.ts';

/**
 * How large a file in memory can be. When it needs more memory, Chromium takes twice as much as before, and it cannot
 * take 2 GB at once.
 */
const MOST_IN_MEMORY = 1e9;

const PROBE = 'where';
const PROBE_SIZE = 64 << 10;
/** A disk's times can be as coarse as 10 ms. */
const PAUSE = 25;
const FLUSHES = 8;
/** In milliseconds. In memory, a flush does nothing. The fastest disk that we have seen needs 0.3 ms. */
const NO_TIME = 0.05;

interface FileInWorker {
  createSyncAccessHandle(): Promise<{ write(from: Uint8Array, options: { at: number }): number; flush(): void; close(): void }>;
}

let known: FilesPlace | undefined;
let finding: Promise<FilesPlace> | undefined;

/** Finds out where the files of this page are. Fails if the browser cannot write now, for example on a full disk. */
export function findPlace(): Promise<FilesPlace> {
  if (known) return Promise.resolve(known);
  finding ??= probe()
    .then((place) => {
      if (place !== 'unsure') known = place;
      return place;
    })
    .finally(() => (finding = undefined));
  return finding;
}

/** How large a file can become without danger for the browser. This is the smaller one until the place is known. */
export const mostInOneFile = (): number => (known === 'disk' ? Infinity : MOST_IN_MEMORY);

/**
 * Three signs. In memory, a file's time stays when something is written, an old `File` can still be read after that, and
 * a flush takes no time. The first two do not depend on how busy the computer is, but on the same part of the browser,
 * so the third has to agree.
 */
async function probe(): Promise<FilesPlace> {
  const top = await navigator.storage.getDirectory();
  const file = await top.getFileHandle(PROBE, { create: true });
  const handle = await whenClosed(() => (file as unknown as FileInWorker).createSyncAccessHandle());
  const times: number[] = [];
  let before: File;
  try {
    const write = (value: number) => {
      const piece = new Uint8Array(PROBE_SIZE).fill(value);
      if (handle.write(piece, { at: 0 }) < piece.length) throw new DOMException('There is no room', 'QuotaExceededError');
      const start = performance.now();
      handle.flush();
      times.push(performance.now() - start);
    };
    write(0);
    before = await file.getFile();
    await new Promise((resolve) => setTimeout(resolve, PAUSE));
    for (let value = 1; value < FLUSHES; value++) write(value);
  } finally {
    // Some systems only change the time now.
    handle.close();
  }
  const hasMoved = (await file.getFile()).lastModified > before.lastModified;
  const isReadable = await before.arrayBuffer().then(() => true, () => false);
  // A busy computer makes a flush longer, but never shorter.
  if (hasMoved && !isReadable && Math.max(...times) > NO_TIME) return 'disk';
  if (!hasMoved && isReadable && Math.min(...times) < NO_TIME) return 'memory';
  return 'unsure';
}
