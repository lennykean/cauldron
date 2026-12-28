// `internalBinding('blob')`: node_blob.cc and what it needs of dataqueue/queue.cc.

import * as files from '../files.ts';
import { AsyncWrap } from '../async.ts';
import { Shared } from './messages.ts';

/** A part of a blob: bytes, or a file as it was when somebody made the blob. */
type Part = { bytes: Uint8Array<ArrayBuffer> } | { file: files.Path; start: number; end: number; changed: number };

const PIECE = 0x1_0000;
const Status = { End: 0, More: 1 } as const;
const EINVAL = -22;

const sizeOf = (part: Part): number => ('bytes' in part ? part.bytes.length : part.end - part.start);

function cut(part: Part, from: number, to: number): Part {
  if ('bytes' in part) return { bytes: part.bytes.subarray(from, to) };
  return { ...part, start: part.start + from, end: part.start + to };
}

class BlobHandle extends Shared {
  readonly #parts: Part[];

  constructor(parts: Part[]) {
    super();
    this.#parts = parts;
  }

  static partsOf(handle: BlobHandle): Part[] {
    return handle.#parts;
  }

  getReader(): Reader {
    return new Reader(this.#parts);
  }

  slice(start: number, end: number): BlobHandle {
    const parts: Part[] = [];
    let at = 0;
    for (const part of this.#parts) {
      const size = sizeOf(part);
      const [from, to] = [Math.max(start - at, 0), Math.min(end - at, size)];
      if (from < to) parts.push(cut(part, from, to));
      at += size;
    }
    return new BlobHandle(parts);
  }
}

class Reader extends AsyncWrap {
  readonly #parts: Part[];
  #index = 0;
  #at = 0;

  constructor(parts: Part[]) {
    super('BLOBREADER');
    this.#parts = parts;
  }

  /** Nothing here has to wait, so nobody has to be woken. */
  setWakeup(_wakeup: unknown): void {}

  pull(callback: (status: number, bytes?: ArrayBuffer) => void): void {
    const part = this.#parts[this.#index];
    if (!part) return callback(Status.End);
    if ('bytes' in part) {
      this.#index++;
      return callback(Status.More, part.bytes.slice().buffer);
    }
    const bytes = readPiece(part, part.start + this.#at);
    if (typeof bytes === 'number') return callback(bytes);
    this.#at += bytes.length;
    if (part.start + this.#at >= part.end) [this.#index, this.#at] = [this.#index + 1, 0];
    callback(Status.More, bytes.slice().buffer);
  }
}

const changeOf = (): number => {
  const state = new Float64Array(18);
  files.readStat(state);
  return state[12]! * 1000 + Math.floor(state[13]! / 1e6);
};

/** Fails if the file is not the same as before. */
function readPiece(part: Extract<Part, { file: files.Path }>, at: number): Uint8Array | number {
  const fd = files.open(part.file, 0, 0);
  if (fd < 0) return fd;
  try {
    const result = files.fstat(fd);
    if (result < 0) return result;
    if (files.statSize() < part.end || changeOf() !== part.changed) return EINVAL;
    const bytes = new Uint8Array(Math.min(PIECE, part.end - at));
    const count = files.read(fd, bytes, at);
    return count > 0 || at === part.end ? bytes.subarray(0, Math.max(count, 0)) : count || EINVAL;
  } finally {
    files.close(fd);
  }
}

/** What `URL.createObjectURL` has made. */
const stored = new Map<string, [handle: BlobHandle, size: number, type: string]>();

export const makeBlob = () => ({
  createBlob: (sources: (Uint8Array<ArrayBuffer> | BlobHandle)[], _length: number) =>
    new BlobHandle(sources.flatMap((source) => (source instanceof BlobHandle ? BlobHandle.partsOf(source) : [{ bytes: source }]))),
  createBlobFromFilePath(path: files.Path) {
    if (files.stat(path) < 0) return undefined;
    const size = files.statSize();
    return [new BlobHandle([{ file: path, start: 0, end: size, changed: changeOf() }]), size];
  },
  concat(parts: (ArrayBuffer | ArrayBufferView<ArrayBuffer>)[]): ArrayBuffer {
    const views = parts.map((part) => (ArrayBuffer.isView(part) ? new Uint8Array(part.buffer, part.byteOffset, part.byteLength) : new Uint8Array(part)));
    const all = new Uint8Array(views.reduce((sum, { length }) => sum + length, 0));
    let at = 0;
    for (const view of views) all.set(view, (at += view.length) - view.length);
    return all.buffer;
  },
  storeDataObject: (id: string, handle: BlobHandle, size: number, type: string) => void stored.set(id, [handle, size, type]),
  getDataObject: (id: string) => stored.get(id),
  revokeObjectURL(url: string) {
    const id = /^blob:nodedata:([^?#]+)$/.exec(url)?.[1];
    if (id) stored.delete(id);
  },
});
