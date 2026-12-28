// Files of the PC as a tar archive, for the engine. The format is the one of `pax`:
// https://pubs.opengroup.org/onlinepubs/9799919799/utilities/pax.html

import type { Item } from './folder.ts';

const BLOCK = 512;
const END = new Uint8Array(2 * BLOCK);

/** Files up to this size are read as a whole, and several of them at the same time. */
const SMALL = 1024 * 1024;
const AHEAD = 24;

/** How much goes out at once. Thousands of tiny pieces would take longer than the files. */
const PIECE = 256 * 1024;

const encoder = new TextEncoder();
const filled = (size: number) => Math.ceil(size / BLOCK) * BLOCK;

/** How many bytes `archiveOf` makes of these, if all files can be read. */
export const sizeOf = (items: Item[]): number => items.reduce((sum, { path, file }) => sum + headers(path, file, true).length + filled(file?.size ?? 0), END.length);

/** A file the browser can no longer read stops the copy unless the caller asks to skip it before its header goes out. */
export function archiveOf(items: Item[], onSkipped?: (path: string) => void): ReadableStream<Uint8Array> {
  const pieces = inLargePieces(piecesOf(items, onSkipped));
  return new ReadableStream({
    async pull(controller) {
      const { value, done } = await pieces.next();
      if (done) controller.close();
      else controller.enqueue(value);
    },
    async cancel() {
      await pieces.return(undefined);
    },
  });
}

const unreadable = (path: string, cause: unknown) =>
  new Error(`Cannot read ${path}. Some files may already have been copied. Choose the folder again.`, { cause });

async function* piecesOf(items: Item[], onSkipped?: (path: string) => void): AsyncGenerator<Uint8Array> {
  const contents: ReturnType<typeof firstBytes>[] = [];
  let next = 0;
  for (const [i, { path, file, isProgram }] of items.entries()) {
    for (; next < Math.min(items.length, i + AHEAD); next++) contents[next] = firstBytes(items[next]!);
    const data = await contents[i];
    delete contents[i];
    if (data && !(data instanceof Uint8Array)) {
      if (!onSkipped) throw unreadable(path, data.cause);
      onSkipped(path);
      continue;
    }
    if (!file || !data) {
      yield headers(path, undefined, true);
      continue;
    }
    yield headers(path, file, isProgram ?? isScript(data));
    if (file.size <= SMALL) yield data;
    else {
      // A header already promised the entire file. Skipping the rest would spoil the archive.
      try {
        let left = file.size;
        for await (const piece of file.stream()) {
          left -= piece.length;
          if (left < 0) throw new Error(`${path} changed size`);
          yield piece;
        }
        if (left !== 0) throw new Error(`${path} changed size`);
      } catch (cause) {
        if (onSkipped) throw cause;
        throw unreadable(path, cause);
      }
    }
    yield new Uint8Array(filled(file.size) - file.size);
  }
  yield END;
}

/** Read ahead without rejecting a promise before the archive reaches this entry. */
async function firstBytes({ file, isUnreadable }: Item) {
  if (isUnreadable) return { cause: undefined };
  if (!file) return;
  try {
    const part = file.size <= SMALL ? file : file.slice(0, 2);
    const data = new Uint8Array(await part.arrayBuffer());
    if (data.length !== part.size) throw new Error(`${file.name} changed size`);
    return data;
  } catch (cause) {
    return { cause };
  }
}

/** All files that the browser cannot read, also those after the one that has ended a copy. */
export async function unreadableIn(items: Item[]): Promise<string[]> {
  const paths: string[] = [];
  for (let i = 0; i < items.length; i += AHEAD) {
    const some = items.slice(i, i + AHEAD);
    const contents = await Promise.all(some.map(firstBytes));
    paths.push(...some.filter((_, n) => contents[n] && !(contents[n] instanceof Uint8Array)).map(({ path }) => path));
  }
  return paths;
}

/** The browser does not say what can be run. What begins with `#!` is made for that. */
export const isScript = (data: Uint8Array) => data[0] === 35 && data[1] === 33;

async function* inLargePieces(pieces: AsyncIterable<Uint8Array>): AsyncGenerator<Uint8Array> {
  let large = new Uint8Array(PIECE);
  let size = 0;
  for await (const piece of pieces) {
    if (size + piece.length > PIECE) {
      yield large.subarray(0, size);
      large = new Uint8Array(PIECE);
      size = 0;
    }
    if (piece.length > PIECE) {
      yield piece;
    } else {
      large.set(piece, size);
      size += piece.length;
    }
  }
  yield large.subarray(0, size);
}

/** What stands in front of a file. Without a file, it is a folder. */
function headers(path: string, file: File | undefined, isProgram: boolean): Uint8Array {
  const name = encoder.encode(file ? path : `${path}/`);
  const about = { mode: isProgram ? 0o755 : 0o644, modified: file?.lastModified ?? Date.now() };
  const own = header(name, { ...about, kind: file ? '0' : '5', size: file?.size ?? 0 });
  if (name.length <= 100) return own;
  // A name that is too long gets an entry of its own, in front of the file.
  const record = encoder.encode(withLength(` path=${file ? path : `${path}/`}\n`));
  const all = new Uint8Array(BLOCK + filled(record.length) + BLOCK);
  all.set(header(encoder.encode('path'), { ...about, kind: 'x', size: record.length }));
  all.set(record, BLOCK);
  all.set(own, BLOCK + filled(record.length));
  return all;
}

/** The length stands at the beginning, and counts itself. */
function withLength(text: string): string {
  const size = encoder.encode(text).length;
  let length = size + 1;
  while (size + String(length).length !== length) length = size + String(length).length;
  return `${length}${text}`;
}

function header(name: Uint8Array, { mode, size, modified, kind }: { mode: number; size: number; modified: number; kind: string }): Uint8Array {
  const block = new Uint8Array(BLOCK);
  const text = (at: number, value: string) => void block.set(encoder.encode(value), at);
  const number = (at: number, length: number, value: number) => text(at, value.toString(8).padStart(length - 1, '0'));
  // As in GNU tar. All programs know it by now.
  const binary = (at: number, length: number, value: number) => {
    for (let i = at + length - 1; i > at; i--, value = Math.floor(value / 256)) block[i] = value % 256;
    block[at] = 0x80;
  };
  block.set(name.subarray(0, 100));
  number(100, 8, mode);
  number(108, 8, 0);
  number(116, 8, 0);
  if (size < 8 ** 11) number(124, 12, size);
  else binary(124, 12, size);
  number(136, 12, Math.max(0, Math.floor(modified / 1000)));
  // The sum counts its own field as spaces.
  text(148, '        ');
  text(156, kind);
  text(257, 'ustar\u000000');
  number(148, 7, block.reduce((sum, byte) => sum + byte, 0));
  return block;
}
