// The files of all containers and volumes as one stream, for a machine that moves into a file
// or to another page. First come four bytes with the length of a list, then the names and sizes
// of the stores as JSON, and then what is in them, one after the other.

import type { StoreSize } from './store-history.ts';

type Bytes = Uint8Array<ArrayBuffer>;

const PIECE = 1 << 20;
/** Enough for tens of thousands of stores. */
const LONGEST_LIST = 16 << 20;

/** The names that the disk worker gives to stores. */
const NAMES = /^(container-[0-9a-z]+\.(index|data|json|removed)|volume-[0-9a-z+_.-]+\.(index|data))$/;

export interface StoreReader {
  stores: StoreSize[];
  read(name: string, at: number, length: number): Promise<Bytes>;
  close(): Promise<void>;
}

/** Reads only as fast as somebody takes the pieces. */
export function streamStores(open: () => Promise<StoreReader>): ReadableStream<Bytes> {
  const pieces = readAll(open);
  return new ReadableStream({
    async pull(stream) {
      const { done, value } = await pieces.next();
      if (done) stream.close();
      else stream.enqueue(value);
    },
    cancel: async () => void (await pieces.return()),
  }, { highWaterMark: 0 });
}

async function* readAll(open: () => Promise<StoreReader>): AsyncGenerator<Bytes, void, void> {
  const { stores, read, close } = await open();
  try {
    const list = new TextEncoder().encode(JSON.stringify(stores));
    const start = new Uint8Array(4 + list.length);
    new DataView(start.buffer).setUint32(0, list.length, true);
    start.set(list, 4);
    yield start;
    for (const [name, size] of stores) {
      for (let at = 0; at < size; at += PIECE) yield read(name, at, Math.min(PIECE, size - at));
    }
  } finally {
    await close();
  }
}

/**
 * Takes such a stream apart. Anybody can have made it, so nothing in it is certain. `write` is
 * called for one store after the other, from its beginning to its end.
 */
export async function takeStores(
  stream: ReadableStream<Uint8Array>,
  write: (name: string, piece: Bytes, at: number) => Promise<void>,
): Promise<void> {
  const reader = stream.getReader();
  let piece = new Uint8Array();
  /** Takes at most `wanted` bytes. Returns none at the end. */
  const take = async (wanted: number): Promise<Bytes> => {
    while (piece.length === 0) {
      const { done, value } = await reader.read();
      if (done) return piece;
      piece = new Uint8Array(value);
    }
    const part = piece.slice(0, wanted);
    piece = piece.subarray(part.length);
    return part;
  };
  const takeAll = async (length: number): Promise<Bytes> => {
    const all = new Uint8Array(length);
    for (let done = 0; done < length; ) {
      const part = await take(length - done);
      if (!part.length) throw new Error('The saved machine is not complete');
      all.set(part, done);
      done += part.length;
    }
    return all;
  };

  try {
    const length = new DataView((await takeAll(4)).buffer).getUint32(0, true);
    if (length > LONGEST_LIST) throw new Error('This is no saved machine');
    for (const [name, size] of checkList(await takeAll(length))) {
      for (let at = 0; at < size; ) {
        const part = await take(Math.min(PIECE, size - at));
        if (!part.length) throw new Error('The saved machine is not complete');
        await write(name, part, at);
        at += part.length;
      }
    }
    if ((await take(1)).length) throw new Error('The saved machine has more in it than it says');
  } catch (error) {
    reader.cancel(error).catch(() => {});
    throw error;
  }
}

function checkList(bytes: Bytes): StoreSize[] {
  let list: unknown;
  try {
    list = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    throw new Error('This is no saved machine');
  }
  const isStore = (store: unknown): store is StoreSize =>
    Array.isArray(store) && store.length === 2 && NAMES.test(String(store[0])) && Number.isSafeInteger(store[1]) && store[1] > 0;
  if (!Array.isArray(list) || !list.every(isStore)) throw new Error('This is no saved machine');
  if (new Set(list.map(([name]) => name)).size < list.length) throw new Error('This is no saved machine');
  return list;
}
