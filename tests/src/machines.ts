// The ways to start our machine for tests: with files in memory or on a disk, and in Chromium.
import { readFile } from 'node:fs/promises';
import { type CliMachine, startInChrome } from '../../machine/chrome/machine.ts';
import { startOnDisk } from '../../machine/cli/disk.ts';
import { type ContainerSpec, Machine, type MachineEvents, type MachineOptions } from '../../machine/src/machine.ts';

/** Larger archives are read again for each container. */
const KEEP_BYTES = 50e6;

async function startInNode(options: MachineOptions & MachineEvents): Promise<CliMachine> {
  const machine = await Machine.start(options);
  const archives = new Map<string, Uint8Array>();
  const readArchive = async (path: string): Promise<Uint8Array> => {
    const kept = archives.get(path);
    // The machine takes the bytes away, so it gets a copy.
    if (kept) return kept.slice();
    const bytes = new Uint8Array(await readFile(path));
    if (bytes.length > KEEP_BYTES) return bytes;
    archives.set(path, bytes);
    return bytes.slice();
  };
  return Object.assign(machine, {
    createFrom: async (container: ContainerSpec, path: string) => machine.create(container, await readArchive(path)),
  });
}

/** Where a machine can run, as `--on` calls it. */
export type Kind = 'node' | 'disk' | 'chromium';

export const startMachine = (kind: Kind, options: MachineOptions & MachineEvents): Promise<CliMachine> =>
  ({ node: startInNode, disk: startOnDisk, chromium: startInChrome })[kind](options);
