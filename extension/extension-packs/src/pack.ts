// The files of an extension, read from the archive that the store gives out. Nothing is unpacked before somebody needs it.
//
// A VSIX is a ZIP file: each file is compressed by itself, and a list at the end says where. So one file can be read
// without the others. The extension's own files are in the folder `extension`.

/** The end of the archive, and an entry of its list. */
const END = 0x06054b50;
const ENTRY = 0x02014b50;
const END_SIZE = 22;
/** The end can have a comment behind it. */
const MOST_COMMENT = 0xffff;
const ROOT = 'extension/';
/** Next to it: what the maker's tool has written down, such as the platform. */
const ABOUT = 'extension.vsixmanifest';
/** Most headers are no longer than this much more than expected, so one read is enough. */
const SLACK = 64;
/** Maximum read for a group of neighbours. Larger files are read on their own. */
const BLOCK = 128 * 1024;

/** An extension can come from a stranger. The largest ones in the store have less than half of this. */
export const MOST_FILES = 50_000;
export const MOST_BYTES = 2 ** 31;
/** So long is the list of that many files, if their names are long. */
const MOST_LIST = 32 * 2 ** 20;

/** Somebody has made it too large, by mistake or not. Everything else that goes wrong here means that it is damaged. */
export class TooLarge extends Error {}

export interface PackedFile {
  size: number;
  /** Linux's permissions. Archives that were made on Windows have none, and nothing in them can be run. */
  mode: number;
}

interface Entry extends PackedFile {
  at: number;
  /** How far the header in front of the file can reach. */
  header: number;
  packed: number;
  isCompressed: boolean;
}

/** Unpacks what `deflate-raw` has made. In a worker that cannot wait, this has to be one that does not need to. */
export type Inflate = (data: Uint8Array, size: number) => Uint8Array;

/** An archive on a disk or in memory. Extensions can have hundreds of megabytes, so it is read in parts. */
export interface Source {
  size: number;
  read(at: number, length: number): Uint8Array;
}

export const inMemory = (data: Uint8Array): Source => ({ size: data.length, read: (at, length) => data.subarray(at, at + length) });

/** For a worker: only there, a blob can be read without waiting. Our Node takes this name away when it starts. */
const { FileReaderSync: Reader } = globalThis as unknown as { FileReaderSync: new () => { readAsArrayBuffer(blob: Blob): ArrayBuffer } };

export function inBlob(blob: Blob): Source {
  const reader = new Reader();
  return { size: blob.size, read: (at, length) => new Uint8Array(reader.readAsArrayBuffer(blob.slice(at, at + length))) };
}

const viewOf = ({ buffer, byteOffset, byteLength }: Uint8Array): DataView => new DataView(buffer, byteOffset, byteLength);

export class Pack {
  readonly #source: Source;
  readonly #inflate: Inflate;
  readonly #files = new Map<string, Entry>();
  #about: Entry | undefined;
  /** The names in each folder. The root is the empty text. */
  readonly #folders = new Map<string, Set<string>>([['', new Set()]]);

  constructor(source: Source, inflate: Inflate) {
    this.#source = source;
    this.#inflate = inflate;
    const decoder = new TextDecoder();
    const { count, at: start, size } = findList(source);
    if (count > MOST_FILES) throw new TooLarge(`The archive has ${count} files, and at most ${MOST_FILES} are possible`);
    if (size > MOST_LIST) throw new TooLarge(`The archive has a list of ${size} bytes, and at most ${MOST_LIST} are possible`);
    const data = source.read(start, size);
    const view = viewOf(data);
    let at = 0;
    let bytes = 0;
    for (let index = 0; index < count; index++) {
      if (at + 46 > data.length || view.getUint32(at, true) !== ENTRY) throw new Error('The archive is damaged: its list ends too early');
      const [nameLength, extraLength, commentLength] = [28, 30, 32].map((offset) => view.getUint16(at + offset, true)) as [number, number, number];
      const name = decoder.decode(data.subarray(at + 46, at + 46 + nameLength));
      this.#add(name, {
        at: view.getUint32(at + 42, true),
        header: 30 + nameLength + extraLength + SLACK,
        packed: view.getUint32(at + 20, true),
        size: view.getUint32(at + 24, true),
        isCompressed: view.getUint16(at + 10, true) !== 0,
        mode: (view.getUint16(at + 40, true) & 0o777) || 0o644,
      });
      bytes += view.getUint32(at + 24, true);
      // A small archive can say that it has more than any disk.
      if (bytes > MOST_BYTES) throw new TooLarge(`The files of the archive have more than ${MOST_BYTES} bytes`);
      at += 46 + nameLength + extraLength + commentLength;
    }
    for (const path of this.#files.keys()) if (this.#folders.has(path)) throw new Error(`The archive has a file and a folder with the same name: ${path}`);
  }

  #add(name: string, entry: Entry): void {
    if (name === ABOUT) this.#about = entry;
    if (!name.startsWith(ROOT) || name.endsWith('/')) return;
    const parts = name.slice(ROOT.length).split('/');
    // A name like this would lead out of the folder of the extension.
    if (parts.some((part) => !part || part === '.' || part === '..' || part.includes('\0'))) throw new Error(`The archive has a file with a wrong name: ${name}`);
    for (let depth = 0; depth < parts.length; depth++) {
      const folder = parts.slice(0, depth).join('/');
      const names = this.#folders.get(folder) ?? new Set();
      this.#folders.set(folder, names.add(parts[depth]!));
    }
    this.#files.set(parts.join('/'), entry);
  }

  /** All files, by their paths without the folder `extension`. */
  get files(): ReadonlyMap<string, PackedFile> {
    return this.#files;
  }

  /** The names in a folder, or nothing if there is no such folder. The root is the empty text. */
  list(folder: string): ReadonlySet<string> | undefined {
    return this.#folders.get(folder);
  }

  /** For `openInPage`. Without a path, of what the maker's tool has written down. */
  placeOf(path?: string): Readonly<Pick<Entry, 'at' | 'packed' | 'size' | 'isCompressed'>> | undefined {
    return path === undefined ? this.#about : this.#files.get(path);
  }

  read(path: string): Uint8Array | undefined {
    const entry = this.#files.get(path);
    if (!entry) return undefined;
    return this.#file(path, entry, this.#source.read(entry.at, entry.header + entry.packed));
  }

  /** Only unpacking reads ahead. Consecutive files in the list usually lie next to each other in the archive. */
  *contents() {
    let start = 0;
    let end = 0;
    const entries: [string, Entry][] = [];
    for (const item of this.#files) {
      const { at, header, packed } = item[1];
      const next = at + header + packed;
      if (entries.length && (at < start || at > end || Math.max(next, end) - start > BLOCK)) {
        yield* this.#block(start, end, entries);
        entries.length = 0;
      }
      if (!entries.length) {
        start = at;
        end = next;
      } else {
        end = Math.max(end, next);
      }
      entries.push(item);
    }
    if (entries.length) yield* this.#block(start, end, entries);
  }

  *#block(start: number, end: number, entries: [string, Entry][]) {
    const bytes = this.#source.read(start, end - start);
    for (const [name, entry] of entries) {
      const offset = entry.at - start;
      const part = bytes.subarray(offset, offset + entry.header + entry.packed);
      yield { path: name, mode: entry.mode, data: this.#file(name, entry, part) };
    }
  }

  #file(path: string, entry: Entry, part: Uint8Array): Uint8Array {
    const start = startOf(part);
    if (start > entry.header) part = this.#source.read(entry.at, start + entry.packed);
    const data = part.subarray(start, start + entry.packed);
    // A caller can transfer the result. Buffer.slice() would keep the whole block.
    const file = entry.isCompressed ? this.#inflate(data, entry.size) : new Uint8Array(data);
    if (file.length !== entry.size) throw new Error(`The archive is damaged: ${path} has ${file.length} bytes and not ${entry.size}`);
    return file;
  }
}

/** Where the data begins. The file has a header of its own, which can be longer than the list says. */
const HEADER = 30;
function startOf(part: Uint8Array): number {
  const view = viewOf(part);
  return HEADER + view.getUint16(26, true) + view.getUint16(28, true);
}

const bytesOf = async (blob: Blob, from: number, to: number): Promise<Uint8Array> => new Uint8Array(await blob.slice(from, to).arrayBuffer());

/** Unpacks no more than `size`, whatever the data says. */
async function inflateLater(data: Uint8Array, size: number): Promise<Uint8Array> {
  const file = new Uint8Array(size);
  let at = 0;
  const parts = new Blob([data as Uint8Array<ArrayBuffer>]).stream().pipeThrough(new DecompressionStream('deflate-raw')).getReader();
  for (let part = await parts.read(); !part.done; part = await parts.read()) {
    if (at + part.value.length > size) {
      await parts.cancel();
      throw new Error('The archive is damaged: a file is longer than its list says');
    }
    file.set(part.value, at);
    at += part.value.length;
  }
  if (at !== size) throw new Error('The archive is damaged: a file is shorter than its list says');
  return file;
}

/** The same archive for a page, which cannot read a blob without waiting. */
export interface PackInPage {
  files: ReadonlyMap<string, PackedFile>;
  list: Pack['list'];
  read(path: string): Promise<Uint8Array | undefined>;
  /** For which platform it was made, such as `linux-arm64`. Nothing if it is for all. */
  platform(): Promise<string | undefined>;
}

export async function openInPage(blob: Blob): Promise<PackInPage> {
  const from = Math.max(0, blob.size - END_SIZE - MOST_COMMENT);
  const end = await bytesOf(blob, from, blob.size);
  const { at, size } = findList(inMemory(end));
  if (size > MOST_LIST) throw new TooLarge(`The archive has a list of ${size} bytes, and at most ${MOST_LIST} are possible`);
  const list = await bytesOf(blob, at, at + size);
  // It only asks for these two parts, as long as nobody reads a file.
  const pack = new Pack({ size: blob.size, read: (start, length) => (start === at && length === size ? list : end.subarray(start - from, start - from + length)) }, () => { throw new Error('Only for a worker'); });
  const read = async (path?: string) => {
    const place = pack.placeOf(path);
    if (!place) return undefined;
    const start = place.at + startOf(await bytesOf(blob, place.at, place.at + HEADER));
    const data = await bytesOf(blob, start, start + place.packed);
    if (place.isCompressed) return inflateLater(data, place.size);
    if (data.length !== place.size) throw new Error(`The archive is damaged: ${path} has ${data.length} bytes and not ${place.size}`);
    return data;
  };
  return {
    files: pack.files,
    list: (folder) => pack.list(folder),
    read,
    async platform() {
      const about = await read();
      return about && /<Identity\b[^>]*\bTargetPlatform="([^"]*)"/.exec(new TextDecoder().decode(about))?.[1];
    },
  };
}

function findList(source: Source): { count: number; at: number; size: number } {
  const length = Math.min(source.size, END_SIZE + MOST_COMMENT);
  const view = viewOf(source.read(source.size - length, length));
  for (let at = length - END_SIZE; at >= 0; at--) {
    if (view.getUint32(at, true) === END) return { count: view.getUint16(at + 10, true), at: view.getUint32(at + 16, true), size: view.getUint32(at + 12, true) };
  }
  throw new Error('This is no archive, or its end is missing');
}
