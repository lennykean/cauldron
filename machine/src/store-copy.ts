// Copies the stores of a container or a volume while programs go on changing them, and deletes what
// is left when a machine stops in the middle of something.
import { nextTurn } from './next-turn.ts';
import type { Look, StoreHistory } from './store-history.ts';
import type { OpenStore } from './stores.ts';

/** How much to copy at once, in bytes. */
const PIECE = 1 << 20;
/** An index that is not complete has a name that begins like this. */
const INCOMPLETE = 'copy-';

/** What the disk worker does takes turns with what others want from it. */
export type InTurn = <T>(act: () => Promise<T>) => Promise<T>;

/** How to copy, and when to stop. */
export interface Copying {
  folder: StoreHistory;
  inTurn: InTurn;
  /** Ends in a turn of its own. After that, the folder may be as it was at an earlier moment. */
  signal: AbortSignal;
}

/** Gives `to` what `from` had when `look` began. Both are names without their endings. */
export async function copyStores(copying: Copying, look: Look, from: string, to: string): Promise<void> {
  const { folder, inTurn, signal } = copying;
  const sizes = new Map(look.stores);
  const copy = (name: string, copied: string) =>
    copyStore(copying, sizes.get(name) ?? 0, (piece, at) => look.read(name, piece, at), copied);
  const incomplete = `${INCOMPLETE}${to}.index`;
  try {
    // Without its index, the other store means nothing. So this can stop at any moment.
    await copy(`${from}.data`, `${to}.data`);
    await copy(`${from}.index`, incomplete);
    await inTurn(async () => {
      signal.throwIfAborted();
      await folder.rename(incomplete, `${to}.index`);
    });
  } catch (error) {
    await inTurn(async () => {
      await folder.delete(incomplete);
      if (!signal.aborted) await folder.delete(`${to}.data`);
    });
    throw error;
  }
}

async function copyStore(
  { folder, inTurn, signal }: Copying,
  size: number,
  read: (piece: Uint8Array, at: number) => Promise<void>,
  to: string,
): Promise<void> {
  const { store, close } = await inTurn(async () => {
    signal.throwIfAborted();
    return closedBy(signal, await folder.open(to, 'change'));
  });
  try {
    // There can be something from a copy that was never finished.
    await inTurn(async () => {
      signal.throwIfAborted();
      store.resize(0);
      store.resize(size);
    });
    const buffer = new Uint8Array(Math.min(size, PIECE));
    for (let at = 0; at < size; at += PIECE) {
      await inTurn(async () => {
        signal.throwIfAborted();
        const piece = buffer.subarray(0, Math.min(size - at, PIECE));
        await read(piece, at);
        // Stores grow ahead of time, so there can be a lot of nothing at the end.
        if (!isEmpty(piece)) store.write(piece, at);
      });
      // Programs may be waiting for the disk.
      await nextTurn();
    }
    await inTurn(async () => {
      signal.throwIfAborted();
      store.flush();
    });
  } finally {
    close();
  }
}

/** Closes the store when the signal comes, unless `close` does it first. */
function closedBy(signal: AbortSignal, store: OpenStore): { store: OpenStore; close: () => void } {
  let isOpen = true;
  const close = () => {
    signal.removeEventListener('abort', close);
    if (isOpen) store.close();
    isOpen = false;
  };
  signal.addEventListener('abort', close);
  return { store, close };
}

/** Whether there are only zeros. The bytes have to begin where their buffer does. */
function isEmpty(bytes: Uint8Array): boolean {
  const words = new Int32Array(bytes.buffer, 0, bytes.length >> 2);
  return words.every((word) => word === 0) && bytes.subarray(words.byteLength).every((byte) => byte === 0);
}

/** Durably marks a waiting removed container with one byte. Deletes the mark again if writing fails. */
export async function markRemoved(folder: Pick<StoreHistory, 'open' | 'delete'>, name: string): Promise<void> {
  const mark = `${name}.removed`;
  const store = await folder.open(mark, 'change');
  try {
    // Must be non-empty: StoreHistory treats a 0-byte store as absent.
    store.resize(1);
    store.write(Uint8Array.of(1), 0);
    store.flush();
  } catch (error) {
    store.close();
    // Otherwise the next start would take the container for a removed one.
    await folder.delete(mark).catch(() => {});
    throw error;
  }
  store.close();
}

/**
 * Deletes what the last machine left behind if it stopped while it copied, created or deleted
 * something. Otherwise, there could never be a new volume with the same name.
 */
export async function tidy(folder: StoreHistory): Promise<void> {
  const names = new Set(await folder.list());
  const removed = new Set<string>();
  for (const name of names) {
    const owner = name.match(/^(container-.*)\.removed$/)?.[1];
    if (!owner) continue;
    const mark = await folder.open(name, 'read');
    let isWhole;
    try {
      isWhole = mark.size() > 0;
    } finally {
      mark.close();
    }
    // One without its byte is from a removal that failed: the container is still there.
    if (isWhole) removed.add(owner);
    else {
      await folder.delete(name);
      names.delete(name);
    }
  }
  for (const owner of removed) {
    // Delete `.index` first and `.removed` last so an interruption still finishes cleanup next time.
    for (const ending of ['.index', '.data', '.json', '.removed']) {
      if (names.has(`${owner}${ending}`)) await folder.delete(`${owner}${ending}`);
      names.delete(`${owner}${ending}`);
    }
  }
  for (const name of names) {
    const owner = name.match(/^((?:container|volume)-.*)\.(?:data|json)$/)?.[1];
    if (name.startsWith(INCOMPLETE) || (owner && !names.has(`${owner}.index`))) await folder.delete(name);
  }
}
