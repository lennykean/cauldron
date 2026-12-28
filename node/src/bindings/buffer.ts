// `internalBinding('buffer')`: node_buffer.cc.

import { codedError } from '../failures.ts';
import {
  bytesOf, decode, decodeAscii, decodeBase64, decodeHex, decodeLatin1, decodeUcs2, decodeUtf8, encode, Encoding,
  parseEncoding, utf8Length, writeBase64, writeHex, writeLatin1, writeUcs2, writeUtf8,
} from '../text.ts';

const outOfRange = (text = 'Index out of range'): never => {
  throw codedError(RangeError, 'ERR_OUT_OF_RANGE', text);
};

/** `ParseArrayIndex`. */
function indexOf(value: unknown, otherwise: number): number {
  if (value === undefined) return otherwise;
  const index = Math.trunc(Number(value)) || 0;
  return index < 0 ? outOfRange() : index;
}

type Slice = (bytes: Uint8Array, start: number, end: number) => string;

/** Makes a function that turns a part of a buffer into text. */
const slicer = (slice: Slice) => (buffer: Uint8Array, from?: number, to?: number): string => {
  const bytes = bytesOf(buffer);
  const { length } = bytes;
  if (!length) return '';
  const start = indexOf(from, 0);
  const end = indexOf(to, length);
  if (end <= start) return '';
  if (end > length) outOfRange();
  return slice(bytes, start, end);
};

type Write = (bytes: Uint8Array, text: string, start: number, size: number) => number;

function writeInto(write: Write, bytes: Uint8Array, text: unknown, offset: unknown, length: unknown): number {
  if (typeof text !== 'string') throw codedError(TypeError, 'ERR_INVALID_ARG_TYPE', 'argument must be a string');
  const start = indexOf(offset, 0);
  if (start > bytes.length) {
    throw codedError(RangeError, 'ERR_BUFFER_OUT_OF_BOUNDS', '"offset" is outside of buffer bounds');
  }
  const size = Math.min(bytes.length - start, indexOf(length, bytes.length - start));
  return size ? write(bytes, text, start, size) : 0;
}

/** Makes a function that writes text into a buffer. */
const writer = (write: Write) =>
  (buffer: Uint8Array, text: unknown, offset?: unknown, length?: unknown): number =>
    writeInto(write, bytesOf(buffer), text, offset, length);

function compareParts(a: Uint8Array, b: Uint8Array): number {
  const length = Math.min(a.length, b.length);
  for (let index = 0; index < length; index++) {
    if (a[index] !== b[index]) return a[index]! < b[index]! ? -1 : 1;
  }
  return Math.sign(a.length - b.length);
}

/** `IndexOfOffset`: where to begin, or -1. */
function startOf(length: number, offset: number, needle: number, isForward: boolean): number {
  if (offset < 0) {
    if (offset + length >= 0) return length + offset;
    return isForward || needle === 0 ? 0 : -1;
  }
  if (offset + needle <= length) return offset;
  if (needle === 0) return length;
  return isForward ? -1 : length - 1;
}

function find(
  buffer: Uint8Array, needle: Uint8Array, offset: number, isForward: boolean, end = buffer.length, isWide = false,
): number {
  const length = isWide ? buffer.length & ~1 : buffer.length;
  let limit = Math.min(Math.max(end, 0), length);
  if (isWide) limit &= ~1;
  let start = startOf(length, offset, needle.length, isForward);
  if (!needle.length) return Math.min(start, limit);
  if (!length || start < 0 || !limit) return -1;
  if (start >= limit) {
    if (isForward) return -1;
    start = limit - 1;
  }
  if (isWide && (needle.length < 2 || limit < 2)) return -1;
  const step = isWide ? 2 : 1;
  const last = limit - needle.length;
  const first = needle[0]!;
  const matches = (at: number) => {
    for (let index = 1; index < needle.length; index++) if (buffer[at + index] !== needle[index]) return false;
    return true;
  };
  if (isWide) start = isForward ? (start + 1) & ~1 : start & ~1;
  if (!isForward) {
    for (let at = Math.min(start, last); at >= 0; at -= step) if (buffer[at] === first && matches(at)) return at;
    return -1;
  }
  if (isWide) {
    for (let at = start; at <= last; at += 2) if (buffer[at] === first && matches(at)) return at;
    return -1;
  }
  for (let at = start; at <= last; at++) {
    at = buffer.indexOf(first, at);
    if (at < 0 || at > last) return -1;
    if (matches(at)) return at;
  }
  return -1;
}

const swap = (size: number) => (buffer: Uint8Array) => {
  const bytes = bytesOf(buffer);
  for (let at = 0; at + size <= bytes.length; at += size) {
    for (let low = at, high = at + size - 1; low < high; low++, high--) {
      const byte = bytes[low]!;
      bytes[low] = bytes[high]!;
      bytes[high] = byte;
    }
  }
  return buffer;
};

/** Returns -1 if there is nothing to fill with, and -2 if the range is wrong. */
function fill(buffer: ArrayBufferView, value: unknown, from: unknown, to: unknown, encoding: unknown): number | void {
  const bytes = bytesOf(buffer);
  const start = indexOf(from, 0);
  const end = indexOf(to, 0);
  if (start > end || end > bytes.length) return -2;
  let pattern: Uint8Array;
  if (ArrayBuffer.isView(value)) pattern = bytesOf(value);
  else if (typeof value === 'string') pattern = encode(value, parseEncoding(encoding));
  else return void bytes.fill(Number(value) & 255, start, end);
  if (!pattern.length) return -1;
  if (start === end) return;
  bytes.set(pattern.subarray(0, end - start), start);
  // Doubles what is there already.
  for (let done = pattern.length; done < end - start; done *= 2) {
    bytes.copyWithin(start + done, start, start + Math.min(done, end - start - done));
  }
}

function isUtf8(value: ArrayBufferView | ArrayBuffer): boolean {
  const bytes = bytesOf(value);
  for (let at = 0; at < bytes.length;) {
    const first = bytes[at]!;
    if (first < 0x80) { at++; continue; }
    const size = first >= 0xc2 && first <= 0xdf ? 2 : first >= 0xe0 && first <= 0xef ? 3 : first >= 0xf0 && first <= 0xf4 ? 4 : 0;
    if (!size || at + size > bytes.length) return false;
    const second = bytes[at + 1]!;
    if (second < (first === 0xe0 ? 0xa0 : first === 0xf0 ? 0x90 : 0x80)) return false;
    if (second > (first === 0xed ? 0x9f : first === 0xf4 ? 0x8f : 0xbf)) return false;
    for (let index = 2; index < size; index++) if ((bytes[at + index]! & 0xc0) !== 0x80) return false;
    at += size;
  }
  return true;
}

/** Returns a negative number instead of an error. The names of these are in lib/buffer.js. */
function btoa(text: string): string | number {
  for (let index = 0; index < text.length; index++) if (text.charCodeAt(index) > 255) return -1;
  const bytes = encode(text, Encoding.Latin1);
  return decodeBase64(bytes, 0, bytes.length);
}

function atob(input: string): string | number {
  let text = input.replace(/[\t\n\f\r ]/g, '');
  if (text.length % 4 === 0) text = text.replace(/==?$/, '');
  if (/[^A-Za-z0-9+/]/.test(text)) return -2;
  if (text.length % 4 === 1) return -1;
  const bytes = encode(text, Encoding.Base64);
  return decodeLatin1(bytes, 0, bytes.length);
}

let bufferPrototype: object;
/** Makes an ordinary array of bytes an instance of Node's `Buffer`. */
export const asBuffer = (bytes: Uint8Array): Uint8Array => Object.setPrototypeOf(bytes, bufferPrototype);

/** Memory that must stay with this thread, because the program has shared it with nobody but still uses it. */
const undetachable = new WeakSet<object>();
export const canDetach = (buffer: object): boolean => !undetachable.has(buffer);

export const makeBuffer = () => ({
  setBufferPrototype(prototype: object) {
    bufferPrototype = prototype;
  },
  setDetachKey: (buffer: ArrayBuffer) => void undetachable.add(buffer),
  createUnsafeArrayBuffer: (size: number) => new ArrayBuffer(size),
  atob,
  btoa,
  byteLengthUtf8: utf8Length,
  copy(source: ArrayBufferView, target: ArrayBufferView, targetStart: number, sourceStart: number, size: number): number {
    bytesOf(target).set(bytesOf(source).subarray(sourceStart, sourceStart + size), targetStart);
    return size;
  },
  copyArrayBuffer(to: ArrayBufferLike, toOffset: number, from: ArrayBufferLike, fromOffset: number, size: number): void {
    new Uint8Array(to, toOffset, size).set(new Uint8Array(from, fromOffset, size));
  },
  compare: (a: ArrayBufferView, b: ArrayBufferView) => compareParts(bytesOf(a), bytesOf(b)),
  compareOffset(
    source: ArrayBufferView, target: ArrayBufferView, targetStart = 0, sourceStart = 0,
    targetEnd = target.byteLength, sourceEnd = source.byteLength,
  ): number {
    if (sourceStart > source.byteLength) outOfRange('The value of "sourceStart" is out of range.');
    if (targetStart > target.byteLength) outOfRange('The value of "targetStart" is out of range.');
    return compareParts(bytesOf(source).subarray(sourceStart, sourceEnd), bytesOf(target).subarray(targetStart, targetEnd));
  },
  fill,
  indexOfBuffer: (buffer: Uint8Array, value: ArrayBufferView, offset: number, encoding: number, isForward: boolean, end?: number) =>
    find(bytesOf(buffer), bytesOf(value), offset, isForward, end, encoding === Encoding.Ucs2),
  indexOfString: (buffer: Uint8Array, value: string, offset: number, encoding: number, isForward: boolean, end?: number) =>
    find(bytesOf(buffer), encode(value, encoding), offset, isForward, end, encoding === Encoding.Ucs2),
  indexOfNumber: (buffer: Uint8Array, value: number, offset: number, isForward: boolean, end?: number) =>
    find(bytesOf(buffer), Uint8Array.of(value), offset, isForward, end),
  swap16: swap(2),
  swap32: swap(4),
  swap64: swap(8),
  isUtf8,
  isAscii: (value: ArrayBufferView | ArrayBuffer) => bytesOf(value).every((byte) => byte < 128),
  asciiSlice: slicer(decodeAscii),
  base64Slice: slicer(decodeBase64),
  base64urlSlice: slicer((bytes, start, end) => decodeBase64(bytes, start, end, true)),
  latin1Slice: slicer(decodeLatin1),
  hexSlice: slicer(decodeHex),
  ucs2Slice: slicer(decodeUcs2),
  utf8Slice: slicer(decodeUtf8),
  base64Write: writer(writeBase64),
  base64urlWrite: writer(writeBase64),
  hexWrite: writer(writeHex),
  ucs2Write: writer(writeUcs2),
  asciiWriteStatic: writer(writeLatin1),
  latin1WriteStatic: writer(writeLatin1),
  utf8WriteStatic: writer(writeUtf8),
});

/** The layout of the state is that of string_decoder.h. */
const State = { IncompleteStart: 0, IncompleteEnd: 4, MissingBytes: 4, BufferedBytes: 5, EncodingField: 6 } as const;

/** Decodes a piece of text, and keeps what is not complete for the next one. */
function decodePiece(state: Uint8Array, piece: ArrayBufferView): string {
  if (!ArrayBuffer.isView(piece)) {
    throw codedError(TypeError, 'ERR_INVALID_ARG_TYPE',
      'The "buf" argument must be an instance of Buffer, TypedArray, or DataView.');
  }
  const encoding = state[State.EncodingField]!;
  let bytes = bytesOf(piece);
  if (encoding !== Encoding.Utf8 && encoding !== Encoding.Ucs2 && encoding !== Encoding.Base64 && encoding !== Encoding.Base64Url) {
    return decode(bytes, 0, bytes.length, encoding);
  }
  const buffered = state[State.BufferedBytes]!;
  if (buffered) {
    const joined = new Uint8Array(buffered + bytes.length);
    joined.set(state.subarray(0, buffered));
    joined.set(bytes, buffered);
    bytes = joined;
  }
  const { rest, missing } = restOf(bytes, encoding);
  const end = bytes.length - rest;
  state.set(bytes.subarray(end), 0);
  state[State.BufferedBytes] = rest;
  state[State.MissingBytes] = missing;
  return decode(bytes, 0, end, encoding);
}

/** How many bytes at the end belong to something that is not complete, and how many are missing. */
function restOf(bytes: Uint8Array, encoding: number): { rest: number; missing: number } {
  const { length } = bytes;
  if (encoding === Encoding.Ucs2) {
    if (length % 2) return { rest: 1 + (isHighHalf(bytes, length - 3) ? 2 : 0), missing: 1 };
    return isHighHalf(bytes, length - 2) ? { rest: 2, missing: 2 } : { rest: 0, missing: 0 };
  }
  if (encoding !== Encoding.Utf8) {
    const rest = length % 3;
    return { rest, missing: rest ? 3 - rest : 0 };
  }
  for (let back = 1; back <= Math.min(3, length); back++) {
    const byte = bytes[length - back]!;
    if ((byte & 0xc0) === 0x80) continue;
    const size = (byte & 0xe0) === 0xc0 ? 2 : (byte & 0xf0) === 0xe0 ? 3 : (byte & 0xf8) === 0xf0 ? 4 : 1;
    return size > back && isPossibleStart(bytes, length - back, back) ? { rest: back, missing: size - back } : { rest: 0, missing: 0 };
  }
  return { rest: 0, missing: 0 };
}

const isHighHalf = (bytes: Uint8Array, at: number): boolean => at >= 0 && (bytes[at + 1]! & 0xfc) === 0xd8;

/** Can a character begin like this? */
function isPossibleStart(bytes: Uint8Array, at: number, count: number): boolean {
  const first = bytes[at]!;
  if (first < 0xc2 || first > 0xf4) return false;
  if (count < 2) return true;
  const second = bytes[at + 1]!;
  if (first === 0xe0) return second >= 0xa0;
  if (first === 0xed) return second <= 0x9f;
  if (first === 0xf0) return second >= 0x90;
  return first !== 0xf4 || second <= 0x8f;
}

export const makeStringDecoder = () => ({
  encodings: ['ascii', 'utf8', 'base64', 'utf16le', 'latin1', 'hex', 'buffer', 'base64url'],
  kIncompleteCharactersStart: 0,
  kIncompleteCharactersEnd: 4,
  kMissingBytes: 4,
  kBufferedBytes: 5,
  kEncodingField: 6,
  kNumFields: 7,
  kSize: 7,
  decode: decodePiece,
  flush(state: Uint8Array): string {
    const encoding = state[State.EncodingField]!;
    let buffered = state[State.BufferedBytes]!;
    if (encoding === Encoding.Ucs2) buffered &= ~1;
    const text = buffered ? decode(state, 0, buffered, encoding) : '';
    state[State.BufferedBytes] = state[State.MissingBytes] = 0;
    return text;
  },
});
