// For tests in Node that need real programs: a machine that runs commands in the images from stores.ts.
import { existsSync, linkSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { Machine, type MachineEvents, type MachineOptions } from '../../src/machine.ts';
import type { ContainerSpec } from '../../src/types.ts';
import type { Images } from './measure.ts';
import { findImages, storesFolder } from './stores.ts';

/** For the option `skip` of a test. The images are there after a measurement, see measure-node.ts. */
export const hasNoImages = !existsSync(storesFolder) && `needs the images in ${storesFolder}`;

export interface Programs {
  machine: Machine;
  /** Runs a command in the container with this number, and returns what it prints. Creates the container if it is new. */
  run(container: number, image: keyof Images, ...args: string[]): Promise<string>;
  remove(container: number): Promise<void>;
}

/** Starts a machine with files on a disk. It stops with the test at the latest. */
export async function startPrograms(t: TestContext, options: MachineOptions & MachineEvents = {}): Promise<Programs> {
  const { images, stores } = await findImages();
  const folder = mkdtempSync(join(tmpdir(), 'cauldron-programs-'));
  for (const name of stores) linkSync(join(storesFolder, name), join(folder, name));
  const machine = await Machine.start({ storage: { folder }, stats: true, ...options });
  t.after(async () => {
    await machine.stop();
    rmSync(folder, { recursive: true });
  });
  const known = new Set<string>();
  const idOf = (container: number) => String(container).repeat(64);
  const run = async (container: number, image: keyof Images, ...args: string[]): Promise<string> => {
    const spec: ContainerSpec = {
      id: idOf(container), image: images[image], hostname: 'here', domainname: '',
      program: { args, env: ['PATH=/usr/local/bin:/bin'], workingDir: '/', user: '', terminal: null, input: false },
      files: [], mounts: [], networks: [], ports: [], shmSize: 1 << 20, init: false,
      limits: { memory: null, memoryReservation: null, memorySwap: null, nanoCpus: null, cpuShares: null },
    };
    if (!known.has(spec.id)) await machine.create(spec);
    known.add(spec.id);
    const program = await machine.start(spec);
    let output = '';
    for (let part; (part = await program.output()); ) output += Buffer.from(part.data).toString();
    await program.exit();
    return output;
  };
  const remove = async (container: number) => {
    await machine.remove(idOf(container));
    known.delete(idOf(container));
  };
  return { machine, run, remove };
}
