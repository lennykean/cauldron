// Copying and clearing the memories of processes.
//
// A process uses a few ranges of its memory, and the emulator knows which ones.
// Everything else is still zero.

import { PAGE } from './kernel.ts';
import type { MemoryImage } from './messages.ts';

/** The module from copy.wat. */
const COPY =
  'AGFzbQEAAAABGQRgAn9/AGADf39/AGACf38Bf2ADf39/AX8CHQIDZW52AnRvAgMAgIAEA2VudgRmcm9tAgMAgIAEAwYFAAEAAgMHKgUEY29weQAABG1vdmUAAQVjbGVhcgACB2lzRW1wdHkAAwZpc1NhbWUABArNAQUMACAAIAAgAfwKAAELDAAgACABIAL8CgABCwsAIABBACAB/AsACzwAA0AgAP0ABAAgAP0ABBD9UCAA/QAEICAA/QAEMP1Q/VD9UwRAQQAPCyAAQcAAaiEAIAAgAUkNAAtBAQtoAANAIAD9AAQAIAH9AEQBAP1RIAD9AAQQIAH9AEQBEP1R/VAgAP0ABCAgAf0ARAEg/VEgAP0ABDAgAf0ARAEw/VH9UP1Q/VMEQEEADwsgAEHAAGohACABQcAAaiEBIAAgAkkNAAtBAQs=';

interface Copier {
  copy(address: number, length: number): void;
  move(address: number, source: number, length: number): void;
  clear(address: number, length: number): void;
  isEmpty(address: number, end: number): number;
  isSame(address: number, source: number, end: number): number;
}

export function decodeBase64(text: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(atob(text), (character) => character.charCodeAt(0));
}

let module: WebAssembly.Module | undefined;

/** Connects two memories. This takes a few microseconds. */
function connect(to: WebAssembly.Memory, from: WebAssembly.Memory): Copier {
  module ??= new WebAssembly.Module(decodeBase64(COPY));
  return new WebAssembly.Instance(module, { env: { to, from } }).exports as unknown as Copier;
}

/** Pairs of a start and a length, one after the other. */
export type Ranges = Uint32Array;

/** The emulator never writes down more than 4096. A hostile program could say anything. */
export const MAX_RANGES = 65_536;

/** Reads a list of ranges. The copy does not change when the memory does. */
export function readRanges(memory: WebAssembly.Memory, address: number, count: number): Ranges {
  if (count > MAX_RANGES) throw new RangeError(`There are ${count} ranges`);
  return new Uint32Array(memory.buffer, address, 2 * count).slice();
}

/** How many bytes ranges have together. */
export function sizeOf(ranges: Ranges): number {
  let bytes = 0;
  for (let at = 0; at < ranges.length; at += 2) bytes += ranges[at + 1];
  return bytes;
}

/** Makes a memory at least this large. */
export function growTo(memory: WebAssembly.Memory, bytes: number): void {
  const missing = Math.ceil((bytes - memory.buffer.byteLength) / PAGE);
  if (missing > 0) memory.grow(missing);
}

/** Where the last range ends. One without bytes can say how large a memory has to be. */
export function endOf(ranges: Ranges): number {
  let end = 0;
  for (let at = 0; at < ranges.length; at += 2) end = Math.max(end, ranges[at] + ranges[at + 1]);
  return end;
}

/**
 * Copies ranges of one memory to the same places in another one, which gets as large as they need. The parent waits for
 * this. So a list from a hostile program must not make it copy the same part again and again.
 */
export function copyRanges(to: WebAssembly.Memory, from: WebAssembly.Memory, ranges: Ranges): void {
  if (sizeOf(ranges) > from.buffer.byteLength) throw new RangeError('The ranges overlap');
  growTo(to, endOf(ranges));
  const { copy } = connect(to, from);
  for (let at = 0; at < ranges.length; at += 2) copy(ranges[at], ranges[at + 1]);
}

/** Copies from one memory to another place in another one. */
export class Mover {
  readonly move: Copier['move'];

  constructor(to: WebAssembly.Memory, from: WebAssembly.Memory) {
    this.move = connect(to, from).move;
  }
}

/** How `isEmpty` and `isSame` step. */
const STEP = 64;

/** Looks whether parts of a memory are empty, or the same as in another one. */
export class Comparer {
  readonly #copier: Copier;

  constructor(memory: WebAssembly.Memory, other = memory) {
    this.#copier = connect(memory, other);
  }

  /** If the ends are not where this can look, it says no. */
  isEmpty(start: number, end: number): boolean {
    return (start | end) % STEP === 0 && start < end && this.#copier.isEmpty(start, end) !== 0;
  }

  /** The same. `source` is where it begins in the other memory. */
  isSame(start: number, end: number, source: number): boolean {
    return (start | end) % STEP === 0 && start < end && this.#copier.isSame(start, source, end) !== 0;
  }
}

/** Copies parts of a memory to a place outside of any. */
export function saveParts(memory: WebAssembly.Memory, parts: Ranges): MemoryImage {
  const { buffer } = memory;
  const contents = new SharedArrayBuffer(sizeOf(parts));
  const all = new Uint8Array(contents);
  for (let index = 0, at = 0; index < parts.length; index += 2) {
    all.set(new Uint8Array(buffer, parts[index], parts[index + 1]), at);
    at += parts[index + 1];
  }
  return { size: buffer.byteLength, parts, contents };
}

/** Puts them back. Everything else stays as it is. */
export function loadParts(memory: WebAssembly.Memory, { size, parts, contents }: MemoryImage): void {
  growTo(memory, size);
  const all = new Uint8Array(memory.buffer);
  for (let index = 0, at = 0; index < parts.length; index += 2) {
    all.set(new Uint8Array(contents, at, parts[index + 1]), parts[index]);
    at += parts[index + 1];
  }
}

/** For tests: writes nonsense everywhere outside of the parts, which have to be in order. */
export function spoilRest(memory: WebAssembly.Memory, { parts }: MemoryImage): void {
  const all = new Uint8Array(memory.buffer);
  let done = 0;
  for (let index = 0; index < parts.length; index += 2) {
    all.fill(0xaa, done, parts[index]);
    done = parts[index] + parts[index + 1];
  }
  all.fill(0xaa, done);
}

/**
 * For tests: the first address where a memory is not like its image, or null. What is in none of
 * the parts has to be zero.
 */
export function firstDifference(memory: WebAssembly.Memory, { parts, contents }: MemoryImage): number | null {
  const { buffer } = memory;
  const list: { start: number; end: number; at: number }[] = [];
  for (let index = 0, at = 0; index < parts.length; index += 2) {
    list.push({ start: parts[index], end: parts[index] + parts[index + 1], at });
    at += parts[index + 1];
  }
  let done = 0;
  for (const { start, end, at } of [...list.sort((a, b) => a.start - b.start), { start: buffer.byteLength, end: 0, at: 0 }]) {
    const used = firstUsed(buffer, done, start);
    if (used !== null) return used;
    const length = Math.max(end - start, 0);
    const index = compare(new Uint8Array(buffer, start, length), new Uint8Array(contents, at, length));
    if (index >= 0) return start + index;
    done = Math.max(done, end);
  }
  return null;
}

const ZEROS = new Uint8Array(PAGE);

/** Returns the index of the first difference, or -1. On shared memory, `findIndex` is a hundred times slower. */
function compare(is: Uint8Array, was: Uint8Array): number {
  for (let index = 0; index < is.length; index++) if (is[index] !== was[index]) return index;
  return -1;
}

/** Of the pages that nobody uses, `firstUsed` looks at one in so many, always the same ones in this worker. */
const SAMPLE = 16;
const FIRST_OF_SAMPLE = Math.floor(Math.random() * SAMPLE);

/**
 * Finds a byte that is not zero in a part of a memory, or returns null. It looks at the pages at both
 * ends, where mistakes are likely, and only at some of the others: a look at a page gives it RAM, and
 * there can be gigabytes of them.
 */
function firstUsed(buffer: ArrayBufferLike, start: number, end: number): number | null {
  for (let at = start, next; at < end; at = next) {
    const page = Math.floor(at / PAGE);
    next = Math.min((page + 1) * PAGE, end);
    if (at > start && next < end && page % SAMPLE !== FIRST_OF_SAMPLE) continue;
    const index = compare(new Uint8Array(buffer, at, next - at), ZEROS);
    if (index >= 0) return at + index;
  }
  return null;
}

/** Clears a memory, again and again. */
export class Cleaner {
  readonly #clear: Copier['clear'];

  constructor(memory: WebAssembly.Memory) {
    this.#clear = connect(memory, memory).clear;
  }

  clear(ranges: Ranges): void {
    for (let at = 0; at < ranges.length; at += 2) this.#clear(ranges[at], ranges[at + 1]);
  }
}
