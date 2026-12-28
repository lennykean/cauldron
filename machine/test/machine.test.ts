// Runs the cases in Node. Those with an image need .cache/rootfs and an emulator.
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { imagesFolder } from '../cli/images.ts';
import { cases } from './cases.ts';
import { Sandbox } from './sandbox.ts';

const folder = (path: string) => fileURLToPath(new URL(path, import.meta.url));
export const FOLDERS = { programs: folder('../../kernel/build/programs'), rootfs: imagesFolder() ?? '' };

const read = async (path: string) => {
  const [name, file] = path.split('/') as [keyof typeof FOLDERS, string];
  return new Uint8Array(await readFile(join(FOLDERS[name], file)));
};

const hasEmulator = existsSync(folder('../../cpu/dist/emulator.wasm'));
// Until the kernel has the new interface for workers.
const kernel = await WebAssembly.compile(await readFile(folder('../../kernel/build/babayaga.wasm')));
const isReady = WebAssembly.Module.exports(kernel).some(({ name }) => name === 'host.next_start');

for (const [name, { image, disk, waitsFor, seconds = 20, run }] of Object.entries(cases)) {
  const isMissing = image && !(hasEmulator && existsSync(join(FOLDERS.rootfs, `${image}.tar`)));
  const skip = (isMissing && `needs the emulator and ${image}`) || (waitsFor && `waits for ${waitsFor}`);
  test(name, { skip: isReady ? skip : 'the kernel is not ready', timeout: 1000 * seconds }, async (context) => {
    const store = disk && mkdtempSync(join(tmpdir(), 'cauldron-machine-'));
    const sandbox = await Sandbox.start(read, { stats: true, storage: store ? { folder: store, ...disk } : undefined });
    try {
      const measured = await run(sandbox);
      if (measured) context.diagnostic(measured);
    } catch (error) {
      if (sandbox.log.length) (error as Error).message += `\nLog:\n${sandbox.log.join('\n')}`;
      throw error;
    } finally {
      await sandbox.stop();
      if (store) rmSync(store, { recursive: true, force: true });
    }
  });
}
