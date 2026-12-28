// What browsers and Node do differently for images.
//
// `import { host } from '#images-host'` gets the right one, as with `#platform`.

import type { RegistryAccess } from '../images.ts';

/** A folder in the browser's private file system, or a path in Node. It can go to other threads. */
export type Folder = FileSystemDirectoryHandle | string;

/** The stores in a folder. Their names are in docs/machine.md, in the section "Stores". */
export interface Stores {
  names(): Promise<string[]>;
  /** Null if there is no such store. */
  read(name: string): Promise<Uint8Array<ArrayBuffer> | null>;
  stream(name: string): Promise<ReadableStream<Uint8Array<ArrayBuffer>>>;
  /** For an upload. Its contents stay on the disk. */
  blob(name: string): Promise<Blob>;
  /** Replaces the contents. */
  write(name: string, data: Uint8Array): Promise<void>;
  /** Replaces a store that has the new name already. */
  rename(from: string, to: string): Promise<void>;
  /** It is no error if there is no such store. */
  delete(name: string): Promise<void>;
  /** Creates a store that grows. In a browser, only a worker can do this. */
  create(name: string): Promise<NewStore>;
  /** Returns when the names of all stores are safe, too. Only browsers need this. */
  settle?(): Promise<void>;
}

export interface NewStore {
  /** Does not keep `data`. */
  append(data: Uint8Array): void;
  /** Returns when everything is safe, also if the PC loses power. */
  flush(): void;
  close(): void;
}

/** Computes SHA-256. */
export interface Hasher {
  /** Does not keep `data`. */
  add(data: Uint8Array): void;
  /** Returns 64 hexadecimal digits. */
  finish(): string;
}

export interface Host {
  openStores(folder: Folder): Stores;
  /**
   * A hasher from the system. Browsers have none that takes its data in pieces. There, our own
   * needs more time than anything else that happens to a layer, so other workers do it.
   */
  newHasher: (() => Hasher) | null;
  /** How to reach registries from here. */
  defaultAccess(): RegistryAccess;
}

/** What Linux says when a disk is full. */
export const NO_SPACE = 'no space left on device';

/** The names of all stores. Digests are without `sha256:`. */
export const storeNames = {
  archive: (digest: string) => `layer-${digest}.tar`,
  layerIndex: (digest: string) => `layer-${digest}.index`,
  imageIndex: (id: string) => `image-${id}.index`,
  config: (id: string) => `image-${id}.json`,
  /** The list of images has two versions, so that one of them is always complete. */
  list: (version: number) => `images-${version % 2}`,
  /** Everything of ours that is not in the list can be deleted. */
  isDeletable: (name: string) => name.startsWith('layer-') || name.startsWith('image-'),
};
