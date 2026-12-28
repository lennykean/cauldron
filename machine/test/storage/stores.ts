// Real images for measurements, in .cache/storage/stores of the main folder. The first run
// pulls them from the project's own mirror, which tools/env.sh describes.
import { existsSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openImageStore } from '../../src/images.ts';
import type { Images } from './measure.ts';

/** Worktrees are inside of the main folder. */
function findCache(): string {
  for (let folder = dirname(fileURLToPath(import.meta.url)); folder !== dirname(folder); folder = dirname(folder)) {
    if (existsSync(join(folder, '.cache'))) return join(folder, '.cache');
  }
  throw new Error('There is no folder .cache');
}

export const storesFolder = join(findCache(), 'storage/stores');

const NAMES = { python: 'python:3.13-alpine', node: 'node:24-alpine' };

/** The IDs of the images, and the names of all stores that they need. */
export async function findImages(): Promise<{ images: Images; stores: string[] }> {
  const store = await openImageStore({ folder: storesFolder, registries: { mirrors: { 'docker.io': 'http://127.0.0.1:5001' } } });
  const pull = async (name: string) => {
    const existing = (await store.list()).find(({ names }) => names.some((full) => full.endsWith(name)));
    return existing ?? store.pull({ name, platforms: ['linux/arm64'], login: null }, () => {});
  };
  const [python, node] = [await pull(NAMES.python), await pull(NAMES.node)];
  store.close();
  const wanted = [python, node].flatMap(({ id, layers }) => [id, ...layers.map(({ digest }) => digest)]).map((digest) => digest.slice(7));
  const stores = readdirSync(storesFolder).filter((name) => wanted.some((digest) => name.includes(digest)));
  return { images: { python: python.id, node: node.id }, stores };
}
