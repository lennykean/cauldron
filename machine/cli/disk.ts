// Machines in Node with their files on a disk, as in the product. The disk is a folder that goes
// together with this process.
import { createReadStream, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { openImageStore } from '../src/images.ts';
import { type ContainerSpec, Machine, type MachineEvents, type MachineOptions } from '../src/machine.ts';

const DISK = 'cauldron-disk.';

/** If somebody has killed a process before, its folder goes now. */
function newDisk(): string {
  for (const name of readdirSync(tmpdir()).filter((name) => name.startsWith(DISK))) {
    try {
      process.kill(Number(name.slice(DISK.length)), 0);
    } catch {
      rmSync(join(tmpdir(), name), { recursive: true, force: true });
    }
  }
  const folder = join(tmpdir(), `${DISK}${process.pid}`);
  mkdirSync(folder, { recursive: true });
  process.once('exit', () => rmSync(folder, { recursive: true, force: true }));
  return mkdtempSync(join(folder, 'disk-'));
}

export async function startOnDisk(options: MachineOptions & MachineEvents) {
  const folder = newDisk();
  const store = await openImageStore({ folder });
  const machine = await Machine.start({ ...options, storage: { folder } });
  const addImage = async (archive: string): Promise<string> => {
    const { digest } = await store.addLayer(Readable.toWeb(createReadStream(archive)) as ReadableStream<Uint8Array<ArrayBuffer>>);
    const config = { architecture: 'arm64', os: 'linux', config: {}, rootfs: { type: 'layers', diff_ids: [digest] } };
    return (await store.addImage(JSON.stringify(config))).id;
  };
  const images = new Map<string, Promise<string>>();
  return Object.assign(machine, {
    /** The first container with an archive makes an image with one layer from it. */
    createFrom: async (container: ContainerSpec, archive: string): Promise<void> => {
      if (!images.has(archive)) images.set(archive, addImage(archive));
      container.image = await images.get(archive)!;
      await machine.create(container);
    },
  });
}
