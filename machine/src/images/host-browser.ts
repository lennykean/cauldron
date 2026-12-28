import { findPlace, mostInOneFile } from './files-in-memory.ts';
import { writeNames } from '../safe-names.ts';
import type { Host, NewStore, Stores } from './host.ts';

/** What only workers can do with a file. TypeScript knows it, but not together with the types of pages. */
interface FileInWorker {
  createSyncAccessHandle(): Promise<{
    write(data: Uint8Array, options: { at: number }): number;
    truncate(size: number): void;
    flush(): void;
    close(): void;
  }>;
}

/** Not in TypeScript's types yet. */
interface MovableFile {
  move(name: string): Promise<void>;
}

/** How long to try again if somebody else still has a store open, and the longest pause. */
const PATIENCE = 5000;
const LONGEST_PAUSE = 50;
const STAYS_OPEN = 'The browser keeps files of Cauldron open that nobody uses any more. This happens when the data of this page is deleted while the page is open. Quit the browser, with all of its windows, and start it again';

const sleep = (milliseconds: number) => new Promise((resolve) => setTimeout(resolve, milliseconds));

/** Another handle closes at any moment, for example when its worker ends. */
export async function whenClosed<T>(action: () => Promise<T>): Promise<T> {
  const start = performance.now();
  for (let pause = 5; ; pause = Math.min(2 * pause, LONGEST_PAUSE)) {
    try {
      return await action();
    } catch (error) {
      const isOpen = (error as Error).name === 'NoModificationAllowedError';
      if (!isOpen) throw error;
      // Nobody else can have it: only one page has the engine, and this one waits for its own files. See deleted-files.ts.
      if (performance.now() - start > PATIENCE) throw new DOMException(STAYS_OPEN, 'NoModificationAllowedError');
      await sleep(pause);
    }
  }
}

const STORES_KEY = Symbol.for('cauldron.stores.key');

function openStores(folder: FileSystemDirectoryHandle): Stores {
  const isMissing = (error: unknown) => (error as Error).name === 'NotFoundError';
  const stores: Stores = {
    names: () => Array.fromAsync(folder.keys()),
    async read(name) {
      try {
        const file = await (await folder.getFileHandle(name)).getFile();
        return new Uint8Array(await file.arrayBuffer());
      } catch (error) {
        if (isMissing(error)) return null;
        throw error;
      }
    },
    stream: async (name) => (await (await folder.getFileHandle(name)).getFile()).stream(),
    blob: async (name) => (await folder.getFileHandle(name)).getFile(),
    async write(name, data) {
      if ('createSyncAccessHandle' in FileSystemFileHandle.prototype) {
        const store = await createStore(folder, name);
        try {
          store.append(data);
          store.flush();
        } finally {
          store.close();
        }
        return;
      }
      // Outside of a worker there is no way to know when the contents are safe.
      const handle = await folder.getFileHandle(name, { create: true });
      const writable = await handle.createWritable();
      await writable.write(data as Uint8Array<ArrayBuffer>);
      await writable.close();
    },
    async rename(from, to) {
      const file = (await folder.getFileHandle(from)) as unknown as MovableFile;
      await whenClosed(() => file.move(to));
    },
    async delete(name) {
      await whenClosed(() => folder.removeEntry(name)).catch((error) => {
        if (!isMissing(error)) throw error;
      });
    },
    create: (name) => createStore(folder, name),
    settle: () => writeNames(folder),
  };
  Object.defineProperty(stores, STORES_KEY, { value: folder });
  return stores;
}

async function createStore(folder: FileSystemDirectoryHandle, name: string): Promise<NewStore> {
  const file = (await folder.getFileHandle(name, { create: true })) as unknown as FileInWorker;
  const handle = await whenClosed(() => file.createSyncAccessHandle());
  let size = 0;
  handle.truncate(0);
  // Long before the first GB is there, this knows more.
  findPlace().catch(() => {});
  return {
    append(data) {
      if (size + data.length > mostInOneFile()) throw new DOMException('Files in the memory of a browser cannot be larger than 1 GB', 'QuotaExceededError');
      const written = handle.write(data, { at: size });
      size += written;
      if (written < data.length) throw new DOMException('The browser gives this page no more room', 'QuotaExceededError');
    },
    flush: () => handle.flush(),
    close: () => handle.close(),
  };
}

export const host: Host = {
  openStores: (folder) => openStores(folder as FileSystemDirectoryHandle),
  newHasher: null,
  // Registries do not let web pages read their answers. An extension can.
  defaultAccess: () => (location.protocol === 'chrome-extension:' ? {} : { proxy: '/registry/' }),
};
