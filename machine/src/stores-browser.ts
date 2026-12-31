// Stores in the browser's private file system. Only a worker can open them.
import { holdNames, isDeleted, lookForDeletion } from './deleted-files.ts';
import { findPlace, mostInOneFile } from './images/files-in-memory.ts';
import { whenClosed } from './images/host-browser.ts';
import { isFiller, isOfNames, LOG, SafeNames } from './safe-names.ts';
import { type Access, EIO, ENOENT, ENOSPC, type OpenFolder, type OpenStore, type Room, StoreError } from './stores.ts';

/** TypeScript knows this, but not together with the types of pages, and without the mode. */
interface FileInWorker {
  createSyncAccessHandle(options: { mode: 'read-only' | 'readwrite' }): Promise<Handle>;
}

/** Browsers have this for their private file system. */
interface MovableFile {
  move(name: string): Promise<void>;
}

interface Handle {
  getSize(): number;
  read(to: Uint8Array, options: { at: number }): number;
  write(from: Uint8Array, options: { at: number }): number;
  truncate(size: number): void;
  flush(): void;
  close(): void;
}

const NUMBERS: Record<string, number> = { NotFoundError: ENOENT, QuotaExceededError: ENOSPC };

function explain(name: string, error: unknown): StoreError {
  if (error instanceof StoreError) return error;
  const { name: kind, message } = error as Error;
  return new StoreError(NUMBERS[kind] ?? EIO, `${name}: ${message}`);
}

function attempt<T>(name: string, act: () => T): T {
  try {
    return act();
  } catch (error) {
    throw explain(name, error);
  }
}

/** So often, once in a second, `renew` tries to open a store again. Nothing can go on without it. */
const RENEW_TRIES = 120;

/** A larger file could end the whole browser. See files-in-memory.ts. */
function checkSize(name: string, size: number): void {
  if (size > mostInOneFile()) throw new StoreError(ENOSPC, `${name}: Files in the memory of a browser cannot be larger than 1 GB`, true);
}

async function open(folder: FileSystemDirectoryHandle, name: string, access: Access): Promise<OpenStore> {
  const mode = access === 'read' ? 'read-only' : 'readwrite';
  let file: FileInWorker;
  let handle: Handle;
  try {
    file = (await folder.getFileHandle(name, { create: access === 'change' })) as unknown as FileInWorker;
    handle = await whenClosed(() => file.createSyncAccessHandle({ mode }));
  } catch (error) {
    throw explain(name, error);
  }
  // This takes a moment. Only a store that is large already has to wait for it.
  const place = findPlace().catch(() => {});
  if (handle.getSize() > mostInOneFile() / 2) await place;
  return {
    size: () => attempt(name, () => handle.getSize()),
    read: (to, at) => attempt(name, () => handle.read(to, { at })),
    write: (from, at) => attempt(name, () => {
      checkSize(name, at + from.length);
      // It writes less than it should when there is no more room.
      if (handle.write(from, { at }) < from.length) throw new StoreError(ENOSPC, `${name}: The browser gives this page no more room`);
    }),
    resize: (size) => attempt(name, () => {
      if (size > handle.getSize()) checkSize(name, size);
      handle.truncate(size);
    }),
    flush: () => attempt(name, () => handle.flush()),
    close: () => attempt(name, () => handle.close()),
    async renew() {
      // On a full disk, the browser can forget its files for a while. Then this handle is the only way to the store, so it
      // stays open unless another file can be opened right now.
      (await open(folder, ROOM, 'change')).close();
      handle.close();
      for (let tries = 0; ; tries++) {
        try {
          handle = await whenClosed(() => file.createSyncAccessHandle({ mode }));
          return;
        } catch (error) {
          if (tries === RENEW_TRIES) throw explain(name, error);
          await new Promise((resolve) => setTimeout(resolve, 1000));
        }
      }
    },
  };
}

/** An open store, and what somebody wants of it. */
interface Kept {
  /** Another one after `saveAgain`. */
  store: OpenStore;
  readonly access: Access;
  /** Nobody has closed it. */
  isWanted: boolean;
}

const GONE = 'The browser has deleted everything that was in Cauldron';
/** What copies of `saveAgain` are called until all of them are there. */
const AGAIN = 'again-';
const COMPLETE = `${AGAIN}complete`;
/** How much `saveAgain` copies at once. */
const PIECE = 1 << 20;

/** Grows and shrinks to see how much room there is. It is empty at all other times. */
const ROOM = 'room';
const MOST_ROOM = 2 ** 42;
const LEAST_ROOM = 2 ** 20;
/** While there is this much more, what was found before is still good enough. */
const ENOUGH_ROOM = 2 ** 32;

/**
 * How much more this page can save. `navigator.storage.estimate()` always says that there are 10 GB more in
 * Chrome, whatever is true. So this makes a file as large as possible. Others that write at the same time still find a
 * part of the room, because this stops before it has everything. On Windows, that can take seconds and really takes the
 * room from the disk, and if the page ends in the middle of it, the file stays that large. So with more than enough
 * `expected`, this only looks whether there is enough.
 */
function findRoom(file: OpenStore, expected: number): number {
  if (expected > ENOUGH_ROOM) {
    try {
      file.resize(ENOUGH_ROOM);
      file.resize(0);
      return expected;
    } catch {
      // Something else has taken it.
    }
  }
  let room = 0;
  for (let step = MOST_ROOM; step >= Math.max(LEAST_ROOM, room / 32); step /= 2) {
    try {
      file.resize(room + step);
      room += step;
    } catch {
      // It is less than that.
    }
  }
  file.resize(0);
  return room;
}

/** Takes room on the disk, so that there is some for what programs have written when the disk is full. */
const RESERVE = 'reserve';
const RESERVE_SIZE = 64 << 20;
/** With less than this, the browser's own limit is near, and somebody needs the room more. */
const ENOUGH_FOR_RESERVE = 16 * RESERVE_SIZE;
const isOurs = (name: string) => name === ROOM || name === RESERVE || isOfNames(name);

/** So many files are asked for their sizes at once. The browser answers each of them from another process. */
const AT_ONCE = 32;

/** How much is in all files of this page. `path` leads to the folder with the stores, whose sizes go to `stores`. */
async function sizeOf(folder: FileSystemDirectoryHandle, path: readonly string[] | null, stores: Room['stores']): Promise<number> {
  let sum = 0;
  const isTop = path?.length === 0;
  const folders: FileSystemDirectoryHandle[] = [];
  let files: FileSystemFileHandle[] = [];
  const count = async () => {
    const sizes = files.map(async (file) => {
      try {
        const { size } = await file.getFile();
        sum += size;
        if (isTop && !isOurs(file.name)) stores.push([file.name, size]);
      } catch (error) {
        // Somebody can delete it at the same time. On a full disk, the browser forgets stores for a while, and that is no size.
        if (isTop && !isOurs(file.name) && (error as Error).name !== 'NotFoundError') throw explain(file.name, error);
      }
    });
    files = [];
    await Promise.all(sizes);
  };
  for await (const entry of folder.values()) {
    if (entry.kind === 'file') {
      if (files.push(entry as FileSystemFileHandle) === AT_ONCE) await count();
    }
    // Fillers are gone in a moment. An error here would mean that the disk is full.
    else if (!isFiller(entry.name)) folders.push(entry as FileSystemDirectoryHandle);
  }
  await count();
  for (const inner of folders) sum += await sizeOf(inner, path?.[0] === inner.name ? path.slice(1) : null, stores);
  return sum;
}

/**
 * How long all files of this page are, with what it has elsewhere in the browser. What the browser itself counts for files
 * is not right: Chrome has said 2.22 GB for files of 2.01 GB, also after a reload, and 0 after a new start.
 */
async function usedByAll(path: readonly string[]): Promise<Pick<Room, 'used' | 'stores'>> {
  const { usage = 0, usageDetails } = (await navigator.storage.estimate()) as StorageEstimate & { usageDetails?: { fileSystem?: number } };
  const elsewhere = usageDetails ? Math.max(0, usage - (usageDetails.fileSystem ?? 0)) : 0;
  const stores: Room['stores'] = [];
  const inFiles = await sizeOf(await navigator.storage.getDirectory(), path, stores);
  return { used: elsewhere + inFiles, stores };
}

export const openFolder: OpenFolder = async (folder) => {
  const top = folder as FileSystemDirectoryHandle;
  const path = (await (await navigator.storage.getDirectory()).resolve(top)) ?? [];
  /** The stores that are open. After the browser has deleted all files, these are the last that is left of them. */
  const stores = new Map<string, Kept>();
  let isGone = false;
  /** Those that are about to be closed. */
  const closing = new Map<string, Promise<void>>();
  const isMissing = (name: string) => top.getFileHandle(name).then(() => false, (error) => error.name === 'NotFoundError');
  /** Files that nobody needs any more, and that were deleted while they were open. */
  const left: [string, OpenStore][] = [];
  /** If a file is deleted, closing it never returns: see deleted-files.ts. `saveAgain` can do it later. */
  const closeUnlessDeleted = async (name: string, file: OpenStore): Promise<void> => {
    if (await isMissing(name).catch(() => false)) left.push([name, file]);
    else file.close();
  };
  const keep = (name: string, access: Access, store: OpenStore): OpenStore => {
    const kept: Kept = { store, access, isWanted: true };
    stores.set(name, kept);
    return {
      size: () => kept.store.size(),
      read: (to, at) => kept.store.read(to, at),
      write: (from, at) => kept.store.write(from, at),
      resize: (size) => kept.store.resize(size),
      flush() {
        // The browser would say yes.
        if (isGone) throw new StoreError(EIO, GONE);
        kept.store.flush();
      },
      renew: () => kept.store.renew!(),
      close() {
        kept.isWanted = false;
        // Somebody may still want to read it.
        if (isGone) return;
        const closed = isMissing(name).catch(() => false).then((isMissing) => {
          // See `closeUnlessDeleted`. Then `space` soon finds out that all of them are deleted.
          if (isMissing) return;
          if (stores.get(name) === kept) stores.delete(name);
          kept.store.close();
        });
        closing.set(name, closed);
        void closed.finally(() => closing.get(name) === closed && closing.delete(name));
      },
    };
  };
  let names = await SafeNames.open(top);
  const lookForFolder = async () => {
    if (isGone || !(await isDeleted(path))) return;
    isGone = true;
    await holdNames(path, [...stores.keys(), ...left.map(([name]) => name), ...(names ? [LOG] : [])]);
  };
  lookForDeletion(lookForFolder);
  const reserved = async () => (await (await top.getFileHandle(RESERVE).catch(() => null))?.getFile().catch(() => null))?.size ?? 0;
  const rename = async (from: string, to: string) => {
    try {
      const file = (await top.getFileHandle(from)) as unknown as MovableFile;
      const act = () => whenClosed(() => file.move(to));
      await (names ? names.rename(from, to, act) : act());
    } catch (error) {
      throw explain(from, error);
    }
  };
  /** Gives the copies their names, if all of them are there. Otherwise, they are worth nothing. */
  const finishAgain = async () => {
    const there = new Set(await Array.fromAsync(top.keys()));
    const copies = [...there].filter((name) => name.startsWith(AGAIN) && name !== COMPLETE);
    // Without its index, a data store means nothing. So the index comes last.
    for (const copy of copies.toSorted((a, b) => Number(a.endsWith('.index')) - Number(b.endsWith('.index')))) {
      const name = copy.slice(AGAIN.length);
      // One with this name is only there so that the deleted file could be closed.
      if (there.has(COMPLETE)) await rename(copy, name);
      else await whenClosed(() => top.removeEntry(copy)).catch(() => {});
    }
    if (there.has(COMPLETE)) await whenClosed(() => top.removeEntry(COMPLETE)).catch(() => {});
  };
  // Somebody may have closed the page in the middle of it.
  await finishAgain();
  // The same goes for `findRoom`.
  await whenClosed(() => top.removeEntry(ROOM)).catch(() => {});
  /** What is in use and what was free, when somebody has looked last. */
  let total = 0;
  const releaseReserve = () => whenClosed(() => top.removeEntry(RESERVE)).catch(() => {});
  return {
    async open(name, access) {
      if (isGone) {
        const known = stores.get(name);
        if (!known) throw new StoreError(EIO, GONE);
        return keep(name, known.access, known.store);
      }
      await closing.get(name);
      try {
        if (names && access === 'change' && (await isMissing(name))) await names.create(name);
      } catch (error) {
        throw explain(name, error);
      }
      return keep(name, access, await open(top, name, access));
    },
    async delete(name) {
      if (isGone) {
        const kept = stores.get(name);
        if (kept) left.push([name, kept.store]);
        return void stores.delete(name);
      }
      const act = () => whenClosed(() => top.removeEntry(name));
      try {
        await (names ? names.delete(name, act) : act());
      } catch (error) {
        if ((error as Error).name !== 'NotFoundError') throw explain(name, error);
      }
    },
    rename,
    list: async () => (isGone ? [...stores.keys()] : await Array.fromAsync(top.keys())).filter((name) => !isOurs(name)),
    async space() {
      await lookForFolder();
      if (isGone) return { used: 0, stores: [...stores].map(([name, { store }]) => [name, store.size()]), reserve: 0, free: 0, isKept: false, isDiskFull: false, isDeleted: true, place: 'disk' };
      const { used, stores: sizes } = await usedByAll(path);
      const isKept = await navigator.storage.persisted();
      try {
        const place = await findPlace();
        let free: number;
        if (place === 'disk') {
          const file = await open(top, ROOM, 'change');
          try {
            free = findRoom(file, total - used);
            total = used + free;
          } finally {
            await closeUnlessDeleted(ROOM, file);
          }
        } else {
          // In memory, `findRoom` would end the browser. An absent estimate does not mean the disk is full.
          free = ((await navigator.storage.estimate()).quota ?? Infinity) - used;
        }
        return { used, stores: sizes, reserve: await reserved(), free, isKept, isDiskFull: false, place };
      } catch (error) {
        if ((error as Error).name !== 'QuotaExceededError') throw error;
        return { used, stores: sizes, reserve: await reserved(), free: 0, isKept, isDiskFull: true, place: 'unsure' };
      }
    },
    async keepReserve(room, isDiskFull) {
      if (isGone) return true;
      // Memory needs none, and there it would only take room from others.
      if (mostInOneFile() !== Infinity) return true;
      const file = await open(top, RESERVE, 'change').catch(() => null);
      if (!file) return false;
      try {
        if (file.size() === RESERVE_SIZE) return true;
        // On a full disk, a browser can say that there is hardly any room. That is no reason to go on without a reserve.
        if (room < (isDiskFull ? 2 * RESERVE_SIZE : ENOUGH_FOR_RESERVE)) return !isDiskFull;
        // Zeros could be a hole, which takes no room.
        const piece = new Uint8Array(1 << 20).fill(0xca);
        for (let at = file.size(); at < RESERVE_SIZE; at += piece.length) file.write(piece, at);
        file.flush();
        return true;
      } catch {
        // What it has stays, and the next attempt goes on from there.
        return false;
      } finally {
        await closeUnlessDeleted(RESERVE, file);
      }
    },
    releaseReserve,
    async saveAgain() {
      if (!isGone) return [];
      const wanted = [...stores];
      const others = left.splice(0);
      await holdNames(path, [...wanted, ...others].map(([name]) => name));
      // The browser does not open a file while the deleted one with the same name is open. So the copies have other names,
      // until all of them are safe.
      await names?.close();
      names = null;
      try {
        names = await SafeNames.open(top);
        for (const [name, { store }] of wanted) {
          await names?.create(AGAIN + name);
          const to = await open(top, AGAIN + name, 'change');
          try {
            copyAll(store, to);
          } finally {
            to.close();
          }
        }
        await top.getFileHandle(COMPLETE, { create: true });
      } catch (error) {
        left.push(...others);
        await finishAgain().catch(() => {});
        throw explain('Saving again', error);
      }
      isGone = false;
      for (const [, { store }] of wanted) store.close();
      for (const [name, store] of others) {
        store.close();
        if (!stores.has(name)) await whenClosed(() => top.removeEntry(name)).catch(() => {});
      }
      await finishAgain();
      for (const [name, kept] of wanted) {
        if (kept.isWanted) kept.store = await open(top, name, kept.access);
        else stores.delete(name);
      }
      return wanted.map(([name]) => name);
    },
  };
};

/** Zeros in a long file are mostly places that nobody has used yet. A new file has them without taking room. */
function copyAll(from: OpenStore, to: OpenStore): void {
  const piece = new Uint8Array(PIECE);
  const size = from.size();
  for (let at = 0; at < size; at += PIECE) {
    const part = piece.subarray(0, Math.min(PIECE, size - at));
    from.read(part, at);
    if (part.some((byte) => byte !== 0)) to.write(part, at);
  }
  to.resize(size);
  to.flush();
}
