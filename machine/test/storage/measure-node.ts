// How fast the files of containers are in Node: node test/storage/measure-node.ts
// The images come from .cache/storage/stores of the main folder. See stores.ts.
import { linkSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { measure } from './measure.ts';
import { findImages, storesFolder } from './stores.ts';

const folder = mkdtempSync(join(tmpdir(), 'cauldron-storage-'));
const { images, stores } = await findImages();
for (const name of stores) linkSync(join(storesFolder, name), join(folder, name));
try {
  await measure(folder, images, console.log);
} finally {
  rmSync(folder, { recursive: true });
}
