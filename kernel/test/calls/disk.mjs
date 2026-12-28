// A machine with a disk, for programs that need files as in the product: layers that never
// change, and on top of them what the container has written.
import { createReadStream, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { openImageStore } from '../../../machine/src/images.ts';
import { Machine } from '../../../machine/src/machine.ts';

/** `archive` is the path of a tar file, which becomes the only layer of `image`. */
export async function startWithDisk(archive) {
  const folder = mkdtempSync(join(tmpdir(), 'cauldron-calls-'));
  process.on('exit', () => rmSync(folder, { recursive: true, force: true }));
  const store = await openImageStore({ folder });
  const { digest } = await store.addLayer(Readable.toWeb(createReadStream(archive)));
  const config = { architecture: 'arm64', os: 'linux', config: {}, rootfs: { type: 'layers', diff_ids: [digest] } };
  const { id } = await store.addImage(JSON.stringify(config));
  store.close();
  const machine = await Machine.start({ storage: { folder }, network: { isOffline: true }, onLog: console.warn });
  return { machine, image: id };
}
