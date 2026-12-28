// A browser can delete the files of a page while they are open. What is open can still be used, but Chrome and Brave never
// let go of such a file any more if there is no file of its name when it is closed: closing it never returns, and also
// when the page is gone, nobody can open a file of that name until the browser starts again. The reason is in Chromium's
// `CleanupAccessHandleCapacityAllocationImpl`: it asks for the length of the file, and forgets the rest if there is none.
//
// So whoever has files open looks often whether they are still there. If not, it makes empty ones with the same names, and
// a mark, so that the next start does not take them for what was there before.
import { whenClosed } from './images/host-browser.ts';

/** In the folder of the engine. */
const MARK = 'deleted';
/** How often to look, in milliseconds. Somebody who deletes everything in the settings loads the page again soon. */
const LOOK_EVERY = 1000;

const isMissing = (error: unknown) => (error as Error).name === 'NotFoundError';

async function folderAt(path: readonly string[], create = false): Promise<FileSystemDirectoryHandle> {
  let folder = await navigator.storage.getDirectory();
  for (const name of path) folder = await folder.getDirectoryHandle(name, { create });
  return folder;
}

/** Fails if the browser does not know it. On a full disk it can forget the folder for a while. */
export const isDeleted = (path: readonly string[]): Promise<boolean> =>
  folderAt(path).then(() => false, (error) => {
    if (isMissing(error)) return true;
    throw error;
  });

/** Whether what is in the engine's folder is only there so that deleted files can be closed. */
export const isMarked = (engine: string): Promise<boolean> =>
  folderAt([engine]).then((folder) => folder.getFileHandle(MARK)).then(() => true, (error) => {
    if (isMissing(error)) return false;
    throw error;
  });

/** Makes empty files with these names. The first folder in `path` is the engine's. */
export async function holdNames(path: readonly string[], names: Iterable<string>): Promise<void> {
  await (await folderAt(path.slice(0, 1), true)).getFileHandle(MARK, { create: true });
  const folder = await folderAt(path, true);
  for (const name of names) await folder.getFileHandle(name, { create: true });
}

/** What was open is saved again, so the next start has to keep it. */
export async function unmark(engine: string): Promise<void> {
  await (await folderAt([engine])).removeEntry(MARK).catch((error) => {
    if (!isMissing(error)) throw error;
  });
}

/** At the start, before anybody opens a file. */
export async function clearDeleted(engine: string): Promise<void> {
  if (!(await isMarked(engine))) return;
  const root = await navigator.storage.getDirectory();
  await whenClosed(() => root.removeEntry(engine, { recursive: true }));
}

/** Calls `look` again and again, for as long as this worker lives. */
export function lookForDeletion(look: () => Promise<void>): void {
  const again = () => void look().catch(() => {}).finally(() => setTimeout(again, LOOK_EVERY));
  setTimeout(again, LOOK_EVERY);
}
