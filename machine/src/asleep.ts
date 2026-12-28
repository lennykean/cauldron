// Processes that sleep: what is left of one while its memory is given up.
//
// Most programs of most containers do nothing but wait. A thread that waits for long gives its worker back
// (parking.rs), but the memory of its process stays: 40 MB for nginx, 70 for Postgres, for each of their processes.
// Nearly all of that is their program and its libraries, as they are in the files of the image, and pages that an
// earlier program has used. So after a while, the pool (pool.ts) keeps only the pages that the process has written,
// and where the others are in their files. As soon as somebody wakes one of its threads, it gets a memory again, and
// the thread's worker puts everything back before it goes on.

import { type Kernel, readIdentity } from './kernel.ts';
import { Comparer, growTo, loadParts, Mover, type Ranges, saveParts, sizeOf } from './memory.ts';
import type { MemoryImage } from './messages.ts';
import { nextTurn } from './next-turn.ts';

/** Files that the kernel has open for this thread, by their names. 0 stands for one that is not the right one. */
export type OpenFiles = Map<string, number>;

/** A part of a process's memory that came from a file of an image. */
interface Part {
  start: number;
  length: number;
  /** Where it begins in the file. */
  offset: number;
}

/** As the emulator of the process says it. */
export interface FilePart extends Part {
  path: string;
  /** See `Start.identity`. */
  identity: string;
}

/** What a worker has copied out of a memory. The files may have the rest. */
export interface Copied {
  image: MemoryImage;
  files: FilePart[];
  /** How many bytes were in use. */
  used: number;
  /** For tests: a complete copy. */
  complete?: MemoryImage;
}

/** What is left of a process. All else in its memory was zero. */
export interface Rest {
  /** How large the memory was. */
  size: number;
  images: MemoryImage[];
  /** The kernel has these files open, so that they stay, even if somebody deletes them. */
  files: (Part & { file: number })[];
  /** For tests: what the memory has to be like in the end. */
  complete?: MemoryImage;
}

/** What the emulator writes for each part, in 32-bit words: `memory::FilePart`. */
const WORDS = 6;
/** How much to read from a file at once. */
const PIECE = 1 << 20;
const PAGE = 4096;

/** Reads what `file_parts` has written. */
export function readFileParts(memory: WebAssembly.Memory, address: number, count: number): FilePart[] {
  const words = new Uint32Array(memory.buffer, address, WORDS * count).slice();
  return Array.from({ length: count }, (_, index) => {
    const [start, length, offset, path, pathLength, contents] = words.subarray(WORDS * index);
    const name = new Uint8Array(memory.buffer, path, pathLength).slice();
    return { start, length, offset, path: new TextDecoder().decode(name), identity: readIdentity(memory, contents) };
  });
}

/** What a memory has, except for the parts that a file has as well, and for pages with nothing but zeros. */
export function copyOut(memory: WebAssembly.Memory, used: Ranges, files: FilePart[]): Copied {
  const image = saveParts(memory, withoutZeros(memory, without(used, files)));
  return { image, files, used: sizeOf(used) };
}

/** The ranges without what is in the parts. */
export function without(ranges: Ranges, parts: Part[]): Ranges {
  const sorted = [...parts].sort((a, b) => a.start - b.start);
  const left: number[] = [];
  for (let index = 0; index < ranges.length; index += 2) {
    let at = ranges[index];
    const end = at + ranges[index + 1];
    for (const { start, length } of sorted) {
      if (start + length <= at || start >= end) continue;
      if (start > at) left.push(at, start - at);
      at = start + length;
      if (at >= end) break;
    }
    if (at < end) left.push(at, end - at);
  }
  return Uint32Array.from(left);
}

function withoutZeros(memory: WebAssembly.Memory, ranges: Ranges): Ranges {
  const comparer = new Comparer(memory);
  return choosePages(ranges, (from, to) => !comparer.isEmpty(from, to));
}

/** The pages of the ranges that `isWanted` wants. The first and the last one can be only a part of a page. */
function choosePages(ranges: Ranges, isWanted: (from: number, to: number) => boolean): Ranges {
  const chosen: number[] = [];
  for (let index = 0; index < ranges.length; index += 2) {
    const end = ranges[index] + ranges[index + 1];
    for (let from = ranges[index], to; from < end; from = to) {
      to = Math.min(from - (from % PAGE) + PAGE, end);
      if (!isWanted(from, to)) continue;
      const last = chosen.length - 2;
      if (last >= 0 && chosen[last] + chosen[last + 1] === from) chosen[last + 1] += to - from;
      else chosen.push(from, to - from);
    }
  }
  return Uint32Array.from(chosen);
}

/**
 * Looks which parts are really the same as in the files, and returns what is left of the process then. A program can
 * write into the table that the parts come from. So nothing counts that was not compared.
 *
 * This is on the kernel thread, which does what else there is after each piece. If the process is not asleep any more
 * by then, this returns null. Whoever closes and forgets the files in `open` before the end has to say so there.
 */
export async function compareFiles(
  kernel: Kernel,
  container: number,
  memory: WebAssembly.Memory,
  { image, files, complete }: Copied,
  isAsleep: () => boolean,
  open: OpenFiles = new Map(),
): Promise<Rest | null> {
  // They cannot overlap, unless the program has made them up.
  if (files.reduce((sum, { length }) => sum + length, 0) > memory.buffer.byteLength) throw new RangeError('The files overlap');
  const rest: Rest = { size: image.size, images: [image], files: [], complete };
  const others: number[] = [];
  try {
    for (const { path, identity, start, length, offset } of files) {
      const name = `${identity} ${path}`;
      if (!open.has(name)) open.set(name, openFile(kernel, container, path, identity));
      const file = open.get(name)!;
      for (let at = 0; at < length; at += PIECE) {
        const part = { start: start + at, length: Math.min(PIECE, length - at), offset: offset + at };
        others.push(...(file ? compare(kernel, memory, file, part) : [part.start, part.length]));
        await nextTurn();
        if (!isAsleep()) {
          closeFiles(kernel, open.values());
          return null;
        }
      }
      if (file) rest.files.push({ file, start, length, offset });
    }
  } catch (error) {
    closeFiles(kernel, open.values());
    throw error;
  }
  if (others.length) rest.images.push(saveParts(memory, Uint32Array.from(others)));
  return rest;
}

/** Returns 0 if it is not the file that the process has. */
function openFile(kernel: Kernel, container: number, path: string, identity: string): number {
  const { host } = kernel;
  const file = kernel.withBytes(path, (address, length) => host.open_file(container, address, length));
  // The upper half of the kernel's addresses looks negative, but errors are close to 0.
  if (file < 0 && file >= -4096) return 0;
  const isSame = kernel.with(32, (address) => host.identify_file(file, address) >= 0 && readIdentity(kernel.memory, address) === identity);
  if (isSame) return file;
  host.close_file(file);
  return 0;
}

/** The pages where the memory is not the same as the file. */
function compare(kernel: Kernel, memory: WebAssembly.Memory, file: number, { start, length, offset }: Part): number[] {
  return kernel.with(PIECE, (buffer) => {
    const read = Math.max(kernel.host.read_file(file, offset, buffer, length), 0);
    const comparer = new Comparer(memory, kernel.memory);
    // Behind the end of a file, its last page has zeros. The next reader may find something else in this buffer.
    const isSame = (from: number, to: number) => to - start <= read && comparer.isSame(from, to, buffer + from - start);
    return [...choosePages(Uint32Array.of(start, length), (from, to) => !isSame(from, to))];
  });
}

export function closeFiles({ host }: Kernel, files: Iterable<number>): void {
  for (const file of new Set(files)) if (file) host.close_file(file);
}

/** Puts everything back into a memory with nothing but zeros. The worker is in the kernel, as its thread. */
export function putBack(kernel: Kernel, memory: WebAssembly.Memory, { size, images, files }: Rest): void {
  growTo(memory, size);
  const mover = new Mover(memory, kernel.memory);
  kernel.with(PIECE, (buffer) => {
    for (const { file, start, length, offset } of files) {
      for (let at = 0; at < length; at += PIECE) {
        const most = Math.min(PIECE, length - at);
        const read = kernel.check(kernel.host.read_file(file, offset + at, buffer, most), 'A file of the program');
        mover.move(start + at, buffer, read);
      }
    }
  });
  for (const image of images) loadParts(memory, image);
}

/** Reads what a process has at an address, without waking it. What its files have is missing. */
export function readRest({ images }: Rest, address: number, length: number): Uint8Array {
  const found = new Uint8Array(length);
  for (const { parts, contents } of images) {
    for (let index = 0, at = 0; index < parts.length; at += parts[index + 1], index += 2) {
      const from = Math.max(parts[index], address);
      const to = Math.min(parts[index] + parts[index + 1], address + length);
      if (from < to) found.set(new Uint8Array(contents, at + from - parts[index], to - from), from - address);
    }
  }
  return found;
}

/** How many bytes of RAM it takes. */
export const sizeOfRest = ({ images }: Rest): number => images.reduce((sum, { contents }) => sum + contents.byteLength, 0);
