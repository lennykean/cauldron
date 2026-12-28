import { createHash } from 'node:crypto';
import { closeSync, createReadStream, fsyncSync, mkdirSync, openAsBlob, openSync, writeSync } from 'node:fs';
import { open, readFile, readdir, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import type { Host, NewStore, Stores } from './host.ts';

const STORES_KEY = Symbol.for('cauldron.stores.key');

function openStores(folder: string): Stores {
  mkdirSync(folder, { recursive: true });
  const resolved = path.resolve(folder);
  const place = (name: string) => path.join(folder, name);
  const stores: Stores = {
    names: () => readdir(folder),
    read: (name) =>
      readFile(place(name)).catch((error) => {
        if (error.code === 'ENOENT') return null;
        throw error;
      }),
    stream: async (name) => Readable.toWeb(createReadStream(place(name), { highWaterMark: 1 << 18 })) as ReadableStream<Uint8Array<ArrayBuffer>>,
    blob: (name) => openAsBlob(place(name)),
    async write(name, data) {
      const file = await open(place(name), 'w');
      try {
        await file.writeFile(data);
        await file.sync();
      } finally {
        await file.close();
      }
    },
    rename: (from, to) => rename(place(from), place(to)),
    delete: (name) => rm(place(name), { force: true }),
    create: async (name) => createStore(place(name)),
  };
  Object.defineProperty(stores, STORES_KEY, { value: resolved });
  return stores;
}

function createStore(file: string): NewStore {
  const descriptor = openSync(file, 'w');
  return {
    append(data) {
      for (let done = 0; done < data.length; ) done += writeSync(descriptor, data, done);
    },
    flush: () => fsyncSync(descriptor),
    close: () => closeSync(descriptor),
  };
}

export const host: Host = {
  openStores: (folder) => openStores(folder as string),
  newHasher() {
    const hash = createHash('sha256');
    return { add: (data) => void hash.update(data), finish: () => hash.digest('hex') };
  },
  defaultAccess() {
    const mirror = process.env.CAULDRON_MIRROR;
    return { hasThisPc: true, ...(mirror && { mirrors: { 'docker.io': `http://${mirror}` } }) };
  },
};
