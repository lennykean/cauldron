/** Stores in the browser's private file system, one file each. This only works in a worker. */

import type { Storage } from "../../dist/bindings/wci_images_web_tests.js";

/** TypeScript has this type for workers, but not together with those for pages. */
interface OpenFile {
  read(buffer: Uint8Array, options: { at: number }): number;
  write(data: Uint8Array, options: { at: number }): number;
  getSize(): number;
  truncate(size: number): void;
  flush(): void;
  close(): void;
}

interface FileInWorker {
  createSyncAccessHandle(options: { mode: "read-only" | "readwrite" }): Promise<OpenFile>;
}

export class PrivateStorage implements Storage {
  readonly #folder: FileSystemDirectoryHandle;
  readonly #open = new Map<number, OpenFile>();
  #next = 1;

  private constructor(folder: FileSystemDirectoryHandle) {
    this.#folder = folder;
  }

  static async in(folder: string): Promise<PrivateStorage> {
    const top = await navigator.storage.getDirectory();
    return new PrivateStorage(await top.getDirectoryHandle(folder, { create: true }));
  }

  async open(name: string, access: "read" | "write"): Promise<number> {
    const file = (await this.#folder.getFileHandle(name, { create: access === "write" })) as unknown as FileInWorker;
    // Without a mode, only one worker at a time could have the file open.
    const handle = await file.createSyncAccessHandle({ mode: access === "read" ? "read-only" : "readwrite" });
    // Several calls can be waiting above, so this has to come after it.
    const store = this.#next++;
    this.#open.set(store, handle);
    return store;
  }

  close(store: number): void {
    this.#file(store).close();
    this.#open.delete(store);
  }

  read(store: number, position: number, buffer: Uint8Array): number {
    return this.#file(store).read(buffer, { at: position });
  }

  write(store: number, position: number, data: Uint8Array): void {
    const written = this.#file(store).write(data, { at: position });
    if (written !== data.length) throw new Error("the browser's storage is full");
  }

  size(store: number): number {
    return this.#file(store).getSize();
  }

  resize(store: number, size: number): void {
    this.#file(store).truncate(size);
  }

  flush(store: number): void {
    this.#file(store).flush();
  }

  delete(name: string): Promise<void> {
    return this.#folder.removeEntry(name);
  }

  list(): Promise<string[]> {
    return Array.fromAsync(this.#folder.keys());
  }

  #file(store: number): OpenFile {
    const file = this.#open.get(store);
    if (!file) throw new Error(`store ${store} is not open`);
    return file;
  }
}
