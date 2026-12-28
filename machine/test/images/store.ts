// What the tests of the image store have in common.
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { TestContext } from 'node:test';
import { type ImageStore, openImageStore, type RegistryAccess } from '../../src/images.ts';
import type { Image, PullProgress } from '../../src/types.ts';
import { FakeRegistry, noise, tar } from './registry.ts';

export const ARM = ['linux/arm64', 'linux/amd64'];

/** A store in an empty folder. `reopen` closes it, and opens the same folder again. */
export async function setUp(t: TestContext, registries: RegistryAccess = {}) {
  const folder = await mkdtemp(path.join(os.tmpdir(), 'cauldron-images-'));
  let store = await openImageStore({ folder, registries });
  t.after(async () => {
    store.close();
    await rm(folder, { recursive: true, force: true });
  });
  const registry = await FakeRegistry.start(t);
  return {
    folder,
    registry,
    get store(): ImageStore {
      return store;
    },
    async reopen(access = registries): Promise<ImageStore> {
      store.close();
      store = await openImageStore({ folder, registries: access });
      return store;
    },
    /** Pulls from this registry, and returns the image and the news. */
    async pull(
      name: string,
      options: { platforms?: string[]; login?: object; signal?: AbortSignal; onNews?: (piece: PullProgress) => void } = {},
    ) {
      const news: PullProgress[] = [];
      const { platforms = ARM, login = null, signal, onNews } = options;
      const header = login && Buffer.from(JSON.stringify(login)).toString('base64url');
      const onProgress = (piece: PullProgress) => {
        news.push(piece);
        onNews?.(piece);
      };
      const image = await store.pull({ name: `${registry.host}/${name}`, platforms, login: header }, onProgress, signal);
      return { image, news, steps: (layer: string) => steps(news.filter((piece) => piece.layer === layer)) };
    },
    stores: async () => (await readdir(folder)).filter((name) => !name.startsWith('images-')).sort(),
  };
}

/** Without repetitions. */
const steps = (news: PullProgress[]) => news.map(({ step }) => step).filter((step, i, all) => step !== all[i - 1]);

export const layer = (name: string, size = 1000) => tar({ [name]: noise(size) });

/** All stores that images have to have, and nothing else. */
export const expectedStores = (...images: Image[]) =>
  [
    ...new Set(
      images.flatMap(({ id, layers }) => [
        `image-${id.slice(7)}.index`,
        `image-${id.slice(7)}.json`,
        ...layers.flatMap(({ digest }) => [`layer-${digest.slice(7)}.index`, `layer-${digest.slice(7)}.tar`]),
      ]),
    ),
  ].sort();

/** The data as a stream, in pieces of this size. */
export const stream = (data: Uint8Array, piece = 100_000) =>
  new ReadableStream<Uint8Array>({
    start(controller) {
      for (let at = 0; at < data.length; at += piece) controller.enqueue(data.subarray(at, at + piece));
      controller.close();
    },
  });
