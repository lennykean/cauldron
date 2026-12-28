// Puts the files of an extension where programs in the container find them.

import type { Pack } from './pack.ts';

/** What this needs of Node's `fs`. The same code runs in Node, and in the page on the files of the container. */
export type Files = Pick<typeof import('node:fs'), 'existsSync' | 'mkdirSync' | 'writeFileSync' | 'renameSync'>;

/** Writes many files and their folders at once, which is much faster if each call has a long way. Returns false if it cannot. */
export type StoreFiles = (files: readonly NewFile[]) => boolean;
interface NewFile { path: string; data: Uint8Array; mode: number }
/** Larger files go on their own. */
const BATCH = 1024 * 1024;

/** So long, in ms, nobody else in the worker can do anything. */
const TURN = 20;
const pause = () => new Promise<void>((done) => setImmediate(done));

/**
 * `folder` is the path of the extension, such as `/home/node/.cauldron/extensions/a.b-1.0.0`. It is there with all of its
 * files or not at all: if somebody ends this in the middle, what is left has another name. Returns whether it had to do
 * something. Extensions can write into their own folder, so what is there already stays as it is. `see` gets each file
 * that this writes.
 */
export async function unpack(open: () => Promise<Pack>, folder: string, files: Files, unique: string, see?: (path: string, data: Uint8Array) => void, storeFiles?: StoreFiles): Promise<boolean> {
  if (files.existsSync(folder)) return false;
  const pack = await open();
  const cut = folder.lastIndexOf('/');
  const unfinished = `${folder.slice(0, cut)}/.${folder.slice(cut + 1)}.${unique}`;
  const made = new Set<string>();
  files.mkdirSync(unfinished, { recursive: true });
  const write = ({ path, data, mode }: NewFile) => {
    const parent = path.slice(0, path.lastIndexOf('/'));
    if (!made.has(parent)) files.mkdirSync(parent, { recursive: true });
    made.add(parent);
    files.writeFileSync(path, data, { mode });
  };
  let batch: NewFile[] = [];
  let size = 0;
  const flush = () => {
    if (batch.length && !storeFiles?.(batch)) batch.forEach(write);
    [batch, size] = [[], 0];
  };
  let turn = performance.now();
  for (const { path, mode, data } of pack.contents()) {
    if (size + data.length > BATCH) flush();
    batch.push({ path: `${unfinished}/${path}`, data, mode });
    size += data.length;
    if (!storeFiles || size > BATCH) flush();
    see?.(path, data);
    if (performance.now() - turn > TURN) {
      await pause();
      turn = performance.now();
    }
  }
  flush();
  try {
    files.renameSync(unfinished, folder);
  } catch (error) {
    // Another window of the same project was faster.
    if (!files.existsSync(folder)) throw error;
  }
  return true;
}
