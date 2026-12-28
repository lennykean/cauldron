/**
 * Imitations of the machine and of the image store: a small shell without a kernel, and a few images
 * without files. Everything is gone when they end. See crates/stand-ins.
 */

import { platform } from '#platform';
import type { ImageStoreHost, RuntimeHost } from '../../machine/src/types.ts';
import init, { createImageStore, createMachine } from '../dist/stand-ins/wci_stand_ins_web.js';

export async function createStandIns(): Promise<{ runtime: RuntimeHost; images: ImageStoreHost }> {
  await init({ module_or_path: await platform.compile(new URL('../dist/stand-ins/wci_stand_ins_web_bg.wasm', import.meta.url)) });
  return { runtime: createMachine(), images: createImageStore() };
}
