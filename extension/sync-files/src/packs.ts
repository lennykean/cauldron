// Files that come with the page, and look as if they were in the container. Nobody can change them.

import type { Entry } from './protocol.ts';

/** Where the files of a pack appear, and where the pack itself is. ../pack.ts makes one. */
export interface Pack {
  folder: string;
  url: string;
}

export class Packs {
  readonly #folders = new Map<string, Map<string, Entry>>();
  readonly #files = new Map<string, Uint8Array>();

  async load({ folder, url }: Pack): Promise<void> {
    const response = await fetch(url);
    if (!response.ok) throw new Error(`Cannot load ${url}: ${response.status}`);
    const bytes = await new Response(response.body!.pipeThrough(new DecompressionStream('gzip'))).bytes();
    this.add(folder, bytes);
  }

  /** `bytes` are not compressed any more. */
  add(folder: string, bytes: Uint8Array): void {
    const length = new DataView(bytes.buffer, bytes.byteOffset).getUint32(0, true);
    let from = 4 + length;
    const index: [name: string, size: number][] = JSON.parse(new TextDecoder().decode(bytes.subarray(4, from)));
    for (const [name, size] of index) {
      this.#put(`${folder}/${name}`, bytes.subarray(from, (from += size)));
    }
  }

  /** Undefined if it is not from a pack. */
  read(path: string): Uint8Array | undefined {
    return this.#files.get(path);
  }

  /** What is there in addition to what the container has. */
  list(path: string): readonly Entry[] {
    return [...(this.#folders.get(path)?.values() ?? [])];
  }

  #put(path: string, data: Uint8Array): void {
    this.#files.set(path, data);
    this.#enter(path, { type: 'file', size: data.length, mode: 0o444 });
  }

  /** Puts something into its folder, and that one into the one above. */
  #enter(path: string, about: Pick<Entry, 'type' | 'size' | 'mode'>): void {
    const [above, name] = [path.slice(0, path.lastIndexOf('/')) || '/', path.slice(path.lastIndexOf('/') + 1)];
    let folder = this.#folders.get(above);
    if (!folder) {
      folder = new Map();
      this.#folders.set(above, folder);
      if (above !== '/') this.#enter(above, { type: 'directory', size: 0, mode: 0o555 });
    }
    folder.set(name, { name, user: 0, group: 0, modified: 0, ...about });
  }
}
