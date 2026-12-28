import { COMING, FOLDER, REPLACING } from './everything-messages.ts';

/** Web pages elect an engine owner even while the machine is suspended. */
export const ENGINE = 'engine of cauldron';
/** The machine itself holds this lock, including in the add-on's offscreen document. */
const DISK = `cauldron-folder:${FOLDER}`;
/** A workbench takes this lock briefly while registering for startup recovery. */
export const editorAdmission = (folder: string) => `cauldron-editor-admission:${folder}`;
/** Distinguishes a backup page from another build of Cauldron in windows.ts. */
export const SAVING = 'saving everything';

/** A timeout must also cancel the queued request, or a failed page can take ownership later. */
export async function takeEngine(patience: number): Promise<boolean> {
  const controller = new AbortController();
  const { signal } = controller;
  const timer = setTimeout(() => controller.abort(), patience);
  const acquired = Promise.withResolvers<boolean>();
  try {
    const held = navigator.locks.request(SAVING, { mode: 'shared', signal }, () =>
      navigator.locks.request(ENGINE, { signal }, () =>
        navigator.locks.request(DISK, { signal }, () =>
          navigator.locks.request(editorAdmission(FOLDER), { signal }, () => {
            signal.throwIfAborted();
            acquired.resolve(true);
            return new Promise<never>(() => {});
          }),
        ),
      ),
    );
    return await Promise.race([acquired.promise, held]);
  } catch (error) {
    if (signal.aborted && (error as Error).name === 'AbortError') return false;
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

/** Unreadable storage is not evidence that a replacement finished. */
async function pending(root: FileSystemDirectoryHandle): Promise<boolean> {
  try {
    const coming = await root.getDirectoryHandle(COMING);
    await coming.getFileHandle(REPLACING);
    return true;
  } catch (error) {
    if ((error as Error).name === 'NotFoundError') return false;
    throw error;
  }
}

export async function isWaiting(): Promise<boolean> {
  return pending(await navigator.storage.getDirectory());
}

/** Only the engine lock holder may discard staging, after checking the marker under that lock. */
export async function prepareRecovery(): Promise<boolean> {
  const root = await navigator.storage.getDirectory();
  if (await pending(root)) return true;
  await root.removeEntry(COMING, { recursive: true }).catch((error: Error) => {
    if (error.name !== 'NotFoundError') throw error;
  });
  return false;
}

/** An editor joining an existing engine can check for recovery but must leave staging alone. */
export const forgetRest = (): Promise<boolean> =>
  navigator.locks.request(SAVING, { mode: 'shared' }, () =>
    navigator.locks.request(ENGINE, { ifAvailable: true }, (lock) => lock ? prepareRecovery() : isWaiting()),
  );
