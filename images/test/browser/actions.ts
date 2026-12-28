/** What the tests do with the image store in a browser: on the page itself, or in a worker. */

import { type ImageStore, type ImageStoreOptions, openImageStore } from "../../../machine/src/images.ts";
import type { Image, PullProgress, PushProgress } from "../../../machine/src/types.ts";

let store: ImageStore | undefined;

const openFolder = async (name: string, create = true) =>
  (await navigator.storage.getDirectory()).getDirectoryHandle(name, { create });

/** An archive with one file that is full of zeros. */
function oneFile(name: string, size: number): ReadableStream<Uint8Array<ArrayBuffer>> {
  const header = new Uint8Array(512);
  const write = (text: string, at: number) => header.set(new TextEncoder().encode(text), at);
  write(name, 0);
  for (const [value, at, digits] of [[0o644, 100, 7], [0, 108, 7], [0, 116, 7], [size, 124, 11], [0, 136, 11]]) {
    write(value.toString(8).padStart(digits, "0"), at);
  }
  write("        0", 148);
  write("ustar\x0000", 257);
  write(header.reduce((sum, byte) => sum + byte, 0).toString(8).padStart(6, "0") + "\0 ", 148);
  let rest = Math.ceil(size / 512) * 512 + 1024;
  return new ReadableStream({
    start: (controller) => controller.enqueue(header),
    pull(controller) {
      const length = Math.min(rest, 1 << 20);
      controller.enqueue(new Uint8Array(length));
      rest -= length;
      if (rest === 0) controller.close();
    },
  });
}

export const actions = {
  /** Opens the image store in a folder of the browser's private file system. Returns its images. */
  async open(folder: string, options: Omit<ImageStoreOptions, "folder"> = {}): Promise<Image[]> {
    store = await openImageStore({ folder: await openFolder(folder), ...options });
    return store.list();
  },

  close(): void {
    store?.close();
  },

  /** Pulls an image. Returns how long it took in milliseconds, and all news about its layers. */
  async pull(name: string, platforms: string[]): Promise<{ time: number; image: Image; news: PullProgress[] }> {
    const news: PullProgress[] = [];
    const start = performance.now();
    const image = await store!.pull({ name, platforms, login: null }, (piece) => news.push(piece));
    return { time: performance.now() - start, image, news };
  },

  /** Pushes an image. Returns the same as `pull`. */
  async push(id: string, name: string, login: string | null): Promise<{ time: number; digest: string; news: PushProgress[] }> {
    const news: PushProgress[] = [];
    const start = performance.now();
    const { digest } = await store!.push({ id, name, login }, (piece) => news.push(piece));
    return { time: performance.now() - start, digest, news };
  },

  checkLogin: (registry: string, login: string) => store!.checkLogin({ registry, login }),

  /** Copies images to a store in another folder, layer by layer, as `docker load` and `docker build` make images. */
  async copy(folder: string, ids: string[]): Promise<Image[]> {
    const other = await openImageStore({ folder: await openFolder(folder) });
    try {
      const copies: Image[] = [];
      for (const { id, config, layers } of await store!.list()) {
        if (!ids.includes(id)) continue;
        // The second time, the other store has the layer already.
        for (const { digest } of [...layers, layers[0]]) {
          const added = await other.addLayer(await store!.readLayer(digest));
          if (added.digest !== digest) throw new Error(`${digest} has become ${added.digest}`);
        }
        copies.push(await other.addImage(config));
      }
      return copies;
    } finally {
      other.close();
    }
  },

  /**
   * What `docker build` does: every step adds a layer with one more file, and makes an image that
   * the next step starts from. Returns how long each step took, in milliseconds, and the last image.
   */
  async build(id: string, steps: number): Promise<{ layers: number[]; images: number[]; image: Image }> {
    let image = (await store!.list()).find((one) => one.id === id)!;
    const config = JSON.parse(image.config);
    const times = { layers: [] as number[], images: [] as number[] };
    for (let step = 0; step < steps; step++) {
      const start = performance.now();
      const { digest } = await store!.addLayer(oneFile(`step-${step}`, step));
      const between = performance.now();
      config.rootfs.diff_ids.push(digest);
      image = await store!.addImage(JSON.stringify(config));
      times.layers.push(between - start);
      times.images.push(performance.now() - between);
    }
    return { ...times, image };
  },

  /** Adds a layer with a file of so many bytes, not compressed. */
  async addFile(size: number): Promise<{ time: number; digest: string; size: number }> {
    const start = performance.now();
    const layer = await store!.addLayer(oneFile("file", size));
    return { time: performance.now() - start, ...layer };
  },

  /** An archive that only has its end. */
  addNothing: () => store!.addLayer(new Blob([new Uint8Array(1024)]).stream()),
  addImage: (config: string) => store!.addImage(config),

  /** How many bytes this site has stored. */
  usage: async () => (await navigator.storage.estimate()).usage!,

  list: () => store!.list(),
  remove: (id: string) => store!.remove(id),

  /** Reads all stores in a folder again, and returns the digest of each one. */
  async digests(folder: string): Promise<Record<string, string>> {
    const digests: Record<string, string> = {};
    for await (const [name, handle] of (await openFolder(folder)).entries()) {
      const data = await (await (handle as FileSystemFileHandle).getFile()).arrayBuffer();
      digests[name] = new Uint8Array(await crypto.subtle.digest("SHA-256", data)).toHex();
    }
    return digests;
  },

  async deleteFolder(folder: string): Promise<void> {
    await (await navigator.storage.getDirectory()).removeEntry(folder, { recursive: true });
  },
};

export type Actions = typeof actions;
