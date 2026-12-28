// The part of packs that only a window can do.

/**
 * Lets the browser keep the machine code of translated code for the next visit, see packs-service.ts. `base` is
 * where the files of the machine are. Without this, programs start a little slower after a reload.
 */
export async function keepMachineCode(base: string): Promise<void> {
  // Private windows and some browsers do not have service workers.
  await globalThis.navigator?.serviceWorker?.register(new URL('packs-service.js', base), { type: 'module', scope: new URL('packs-worker.js', base).href });
}
