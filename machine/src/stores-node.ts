// Stores in an ordinary folder.
import { closeSync, constants, fstatSync, fsyncSync, ftruncateSync, mkdirSync, openSync, readdirSync, readSync, renameSync, rmSync, statfsSync, statSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { type Access, EACCES, EIO, ENFILE, ENOENT, ENOSPC, type OpenFolder, type OpenStore, StoreError } from './stores.ts';

const NUMBERS: Record<string, number> = { ENOENT, EACCES, EPERM: EACCES, EMFILE: ENFILE, ENFILE, ENOSPC, EDQUOT: ENOSPC };

/** Node has names for errors where Linux has numbers. */
function attempt<T>(name: string, act: () => T): T {
  try {
    return act();
  } catch (error) {
    const { code = '', message } = error as NodeJS.ErrnoException;
    throw new StoreError(NUMBERS[code] ?? EIO, `${name}: ${message}`);
  }
}

function open(path: string, name: string, access: Access): OpenStore {
  const flags = access === 'read' ? constants.O_RDONLY : constants.O_RDWR | constants.O_CREAT;
  const file = attempt(name, () => openSync(path, flags, 0o644));
  return {
    size: () => attempt(name, () => fstatSync(file).size),
    read: (to, at) => attempt(name, () => {
      let done = 0;
      while (done < to.length) {
        const count = readSync(file, to, done, to.length - done, at + done);
        if (count === 0) break;
        done += count;
      }
      return done;
    }),
    write: (from, at) => attempt(name, () => {
      for (let done = 0; done < from.length; ) done += writeSync(file, from, done, from.length - done, at + done);
    }),
    resize: (size) => attempt(name, () => ftruncateSync(file, size)),
    flush: () => attempt(name, () => fsyncSync(file)),
    close: () => attempt(name, () => closeSync(file)),
  };
}

export const openFolder: OpenFolder = (folder) => {
  const top = folder as string;
  attempt(top, () => mkdirSync(top, { recursive: true }));
  const sizes = () => attempt(top, () => readdirSync(top).flatMap((name) => {
    // Somebody can delete it at the same time.
    const size = statSync(join(top, name), { throwIfNoEntry: false })?.size;
    return size === undefined ? [] : [[name, size] as [string, number]];
  }));
  return {
    open: (name, access) => open(join(top, name), name, access),
    delete: (name) => attempt(name, () => rmSync(join(top, name), { force: true })),
    rename: (from, to) => attempt(from, () => renameSync(join(top, from), join(top, to))),
    list: () => attempt(top, () => readdirSync(top)),
    space: () => attempt(top, () => {
      const { bsize, bavail } = statfsSync(top);
      const stores = sizes();
      const used = stores.reduce((sum, [, size]) => sum + size, 0);
      return { used, stores, reserve: 0, free: bavail * bsize, isKept: true, isDiskFull: bavail === 0, place: 'disk' };
    }),
  };
};
