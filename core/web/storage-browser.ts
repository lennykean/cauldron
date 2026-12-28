/** Stores as files in the browser's private file system (OPFS). It only works in a worker. */

import { clearDeleted, holdNames, isDeleted, isMarked, lookForDeletion, unmark } from '../../machine/src/deleted-files.ts';
import { findPlace, mostInOneFile } from '../../machine/src/images/files-in-memory.ts';
import { whenClosed } from '../../machine/src/images/host-browser.ts';
import { writeNames } from '../../machine/src/safe-names.ts';
import type { SettingsStorage } from './stored-value.ts';

/** Synchronous file handle in OPFS (available only inside workers, not in TypeScript's DOM lib). */
interface SyncAccessHandle {
  read(buffer: ArrayBufferView, options?: { at?: number }): number;
  write(buffer: ArrayBufferView, options?: { at?: number }): number;
  getSize(): number;
  truncate(newSize: number): void;
  flush(): void;
  close(): void;
}

/**
 * To make a name safe, the browser has to write 12 MB, and on a busy drive that takes many seconds. A power cut that comes
 * so soon after the first start of a container may take its log. Everything else has to be there.
 */
const LOGS_LATER = 5000;
const isLog = (name: string) => name.startsWith('log-');

/** `name` is a folder. Two engines need two different ones. */
export async function openStorage(name: string): Promise<SettingsStorage & { saveAgain(): Promise<void>; begin(): Promise<void> }> {
  await clearDeleted(name);
  let root = await navigator.storage.getDirectory();
  let folder = await root.getDirectoryHandle(name, { create: true });
  /** Nobody can have stored anything yet. So the names of all new files become safe together, in `begin`. */
  let isFirst = (await Array.fromAsync(folder.keys())).length === 0;
  const saveNames = () => writeNames(root).catch((error) => console.warn(`The names of new files are not safe yet: ${error.message}`));
  let soon: ReturnType<typeof setTimeout> | undefined;
  /** Many containers can start at once, and none of them has to wait. */
  const saveSoon = () => {
    soon ??= setTimeout(() => {
      soon = undefined;
      void saveNames();
    }, LOGS_LATER);
  };
  let isGone = false;
  /** Files that nobody needs any more, and that were deleted while they were open. See deleted-files.ts. */
  const left: [string, SyncAccessHandle][] = [];
  const files = new Map<number, SyncAccessHandle>();
  const names = new Map<number, string>();
  let next = 1;
  const file = (store: number) => files.get(store)!;
  findPlace().catch(() => {});
  lookForDeletion(async () => {
    // The machine may have noticed it first.
    if (isGone || !((await isDeleted([name])) || (await isMarked(name)))) return;
    isGone = true;
    await holdNames([name], [...names.values(), ...left.map(([file]) => file)]);
  });
  /** A larger file could end the whole browser. */
  const checkSize = (size: number) => {
    if (size > mostInOneFile()) throw new Error('Files in the memory of a browser cannot be larger than 1 GB');
  };
  return {
    async open(name, access) {
      const isNew = access === 'write' && !(await Array.fromAsync(folder.keys())).includes(name);
      const handle = await folder.getFileHandle(name, { create: access === 'write' });
      const file = await whenClosed(() => open(handle, access === 'write'));
      // A flush does not make names safe.
      if (isNew && !isFirst) await (isLog(name) ? saveSoon() : saveNames());
      // Only now, because another file can be opened in the meantime.
      const store = next++;
      files.set(store, file);
      names.set(store, name);
      return store;
    },
    /** From now on, somebody can store something. */
    async begin() {
      if (isFirst) await saveNames();
      isFirst = false;
    },
    close(store) {
      const handle = file(store);
      const name = names.get(store)!;
      if (isGone) left.push([name, handle]);
      // If the browser has deleted the file, closing it never returns.
      else folder.getFileHandle(name).then(() => handle.close(), (error) => (error.name === 'NotFoundError' ? left.push([name, handle]) : handle.close()));
      files.delete(store);
      names.delete(store);
    },
    read: (store, at, buffer) => file(store).read(buffer, { at }),
    write(store, at, data) {
      checkSize(at + data.byteLength);
      const written = file(store).write(data, { at });
      if (written < data.byteLength) throw new Error('There is no space left');
    },
    size: (store) => file(store).getSize(),
    resize(store, size) {
      if (size > file(store).getSize()) checkSize(size);
      file(store).truncate(size);
    },
    flush: (store) => file(store).flush(),
    async rename(from, to) {
      const file = await folder.getFileHandle(from) as unknown as { move(name: string): Promise<void> };
      await whenClosed(() => file.move(to));
      saveSoon();
    },
    async delete(name) {
      // `saveAgain` does it, or the next start.
      if (isGone && left.some(([other]) => other === name)) return;
      try {
        await whenClosed(() => folder.removeEntry(name));
      } catch (error) {
        if ((error as DOMException).name !== 'NotFoundError') throw error;
      }
    },
    list: () => Array.fromAsync(folder.keys()),
    /** After the browser has deleted all files: writes those that are open to new ones. */
    async saveAgain() {
      const others = left.splice(0);
      await holdNames([name], [...names.values(), ...others.map(([other]) => other)]);
      root = await navigator.storage.getDirectory();
      folder = await root.getDirectoryHandle(name);
      for (const [other, handle] of others) {
        handle.close();
        if (![...names.values()].includes(other)) await whenClosed(() => folder.removeEntry(other)).catch(() => {});
      }
      for (const [store, old] of files) {
        const name = names.get(store)!;
        const contents = new Uint8Array(old.getSize());
        old.read(contents, { at: 0 });
        // The browser does not open a file while the deleted one with the same name is open.
        const handle = await folder.getFileHandle(`${name}-again`, { create: true });
        const file = await open(handle, true);
        const written = file.write(contents, { at: 0 });
        file.flush();
        file.close();
        if (written < contents.length) throw new Error('There is no space left');
        old.close();
        await whenClosed(() => (handle as unknown as { move(name: string): Promise<void> }).move(name));
        files.set(store, await whenClosed(() => open(handle, true)));
      }
      await writeNames(root).catch((error) => console.warn(`The names of the files are not safe yet: ${error.message}`));
      await unmark(name);
      isGone = false;
    },
    async used() {
      const sizeOf = async (name: string) => (await (await folder.getFileHandle(name)).getFile()).size;
      const names = await Array.fromAsync(folder.keys());
      // Somebody can delete one in the meantime.
      const sizes = await Promise.all(names.map((name) => sizeOf(name).catch(() => 0)));
      return sizes.reduce((sum, size) => sum + size, 0);
    },
  };
}

/** Chrome can open a file for several readers. TypeScript does not know this option yet. */
function open(handle: FileSystemFileHandle, forWriting: boolean): Promise<SyncAccessHandle> {
  const options = { mode: forWriting ? 'readwrite' : 'read-only' };
  const create = (handle as FileSystemFileHandle & { createSyncAccessHandle(options: object): Promise<SyncAccessHandle> }).createSyncAccessHandle;
  return create.call(handle, options);
}
