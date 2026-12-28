import { staticSite } from './static.ts';
import type { DiskRoom } from '../../server/free-space.ts';
import { isDeleted, isMarked } from '../../machine/src/deleted-files.ts';

const HAS_FOLDER = 'cauldron.hasFolder';

/**
 * Whether the browser has deleted everything since the last visit. It leaves `localStorage` alone when it needs room on
 * the disk. If somebody deletes the data of the page in the settings, that is gone as well, and this returns false.
 * Has to be over before the engine makes a new folder.
 */
export async function wasDeleted(folder: string): Promise<boolean> {
  const hadFolder = localStorage.getItem(HAS_FOLDER) !== null;
  localStorage.setItem(HAS_FOLDER, '');
  if (!hadFolder) return false;
  return (await isDeleted([folder])) || (await isMarked(folder));
}

/** The browser's settings delete `localStorage` as well. */
export const wasDeletedByPerson = (): boolean => localStorage.getItem(HAS_FOLDER) === null;

/** Whether this PC's disk is almost full, from our own server. Null if that may be on another PC. See server/free-space.ts. */
export async function roomOnDisk(): Promise<DiskRoom | null> {
  if (staticSite) return null;
  if (!/^(?:.+\.)?localhost$/.test(location.hostname)) return null;
  const response = await fetch(new URL('/room-on-disk', location.href));
  return response.ok ? response.json() : null;
}

/** How often this asks, in milliseconds. */
const AGAIN = 15_000;

/**
 * Asks the browser not to delete what Cauldron keeps when the disk is full. Chrome and Brave never ask the person. They
 * say yes to pages with a bookmark or with notifications allowed, and only at the next question. So this goes on until
 * then. After that, the promise stays, also over a new start. See "Space" in docs/machine.md.
 */
export async function askToKeepData(): Promise<void> {
  const { storage } = navigator;
  while (!(await storage.persisted()) && !(await storage.persist())) {
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, AGAIN);
      // Whoever has just made a bookmark comes back to the page.
      addEventListener('focus', () => (clearTimeout(timer), resolve()), { once: true });
    });
  }
}
