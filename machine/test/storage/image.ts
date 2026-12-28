// For tests in Node: a folder with a small image, and a rig that uses it.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import type { DiskOptions } from '../../src/disk.ts';
import { openImageStore } from '../../src/images.ts';
import { noise, tar } from '../images/registry.ts';
import { Rig } from './rig.ts';

export const LIBRARY = noise(3_000_000);

const LAYERS: Record<string, string | Uint8Array>[] = [
  { 'etc/name': 'below', 'etc/other': 'other', 'lib/large': LIBRARY },
  { 'etc/name': 'above', 'data/one': '1', 'data/deep/two': '2' },
];

/** The config of an image with these layers. */
export const configOf = (digests: string[]): string =>
  JSON.stringify({ architecture: 'arm64', os: 'linux', config: {}, rootfs: { type: 'layers', diff_ids: digests } });

/** Creates a new folder with this image. It is deleted after the test. */
export async function setUp(t: TestContext): Promise<{ folder: string; image: string; digests: string[] }> {
  const folder = mkdtempSync(join(tmpdir(), 'cauldron-storage-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const store = await openImageStore({ folder });
  const digests: string[] = [];
  for (const files of LAYERS) {
    digests.push((await store.addLayer(new Blob([new Uint8Array(tar(files))]).stream())).digest);
  }
  const { id } = await store.addImage(configOf(digests));
  store.close();
  return { folder, image: id, digests };
}

/** Starts a rig that ends with the test. */
export async function startRig(t: TestContext, options: DiskOptions): Promise<Rig> {
  const rig = await Rig.start(options);
  t.after(() => rig.kill());
  return rig;
}
