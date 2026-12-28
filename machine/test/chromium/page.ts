// The side of the tests that runs in the page. run.ts calls it.
import { cases } from '../cases.ts';
import { type Read, Sandbox } from '../sandbox.ts';

const read: Read = async (path) => {
  const response = await fetch(`/${path}`);
  if (!response.ok) throw new Error(`${path}: ${response.status}`);
  return new Uint8Array(await response.arrayBuffer());
};

export interface Outcome {
  error?: string;
  measured?: string;
  ms: number;
}

async function runCase(name: string): Promise<Outcome> {
  const { run, disk, seconds = 20 } = cases[name];
  const start = performance.now();
  const outcome = (rest: Omit<Outcome, 'ms'>) => ({ ...rest, ms: performance.now() - start });
  let sandbox: Sandbox | undefined;
  try {
    // This page has a profile of its own, so the folder is empty.
    const storage = disk && { folder: await navigator.storage.getDirectory(), ...disk };
    // The scripts of the workers are next to those of the machine.
    sandbox = await Sandbox.start(read, { base: new URL('/dist/', location.href).href, stats: true, storage });
    const late = new Promise<never>((_, reject) => {
      setTimeout(() => reject(new Error(`It did not end within ${seconds} s`)), 1000 * seconds);
    });
    return outcome({ measured: (await Promise.race([run(sandbox), late])) ?? undefined });
  } catch (error) {
    return outcome({ error: [(error as Error).message, ...(sandbox?.log ?? [])].join('\n') });
  } finally {
    await sandbox?.stop();
  }
}

Object.assign(globalThis, {
  machineTests: { cases: Object.entries(cases).map(([name, { image, waitsFor }]) => ({ name, image, waitsFor })), runCase },
});
