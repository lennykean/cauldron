// Texts and bytes, in the encodings of Node's buffers.

import { Decoder, Encoder } from './natives.ts';

/** The numbers of `enum encoding`. */
export const Encoding = { Ascii: 0, Utf8: 1, Base64: 2, Ucs2: 3, Latin1: 4, Hex: 5, Buffer: 6, Base64Url: 7 } as const;

const NAMES: Record<string, number> = {
  ascii: 0, utf8: 1, 'utf-8': 1, base64: 2, ucs2: 3, 'ucs-2': 3, utf16le: 3, 'utf-16le': 3, latin1: 4, binary: 4,
  hex: 5, buffer: 6, base64url: 7,
};

/** `ParseEncoding`: a name or a number, with a default for everything else. */
export function parseEncoding(value: unknown, otherwise: number = Encoding.Utf8): number {
  if (typeof value === 'number') return value;
  if (typeof value !== 'string') return otherwise;
  return NAMES[value] ?? NAMES[value.toLowerCase()] ?? otherwise;
}

const encoder = new Encoder();
const utf8 = new Decoder('utf-8', { ignoreBOM: true });
const utf16 = new Decoder('utf-16le', { ignoreBOM: true });

const fromCharCode = String.fromCharCode;
const applyFromCharCode = fromCharCode.apply.bind(fromCharCode) as (self: null, codes: ArrayLike<number>) => string;

/** Browsers do not decode what is in shared memory. */
const own = (bytes: Uint8Array): Uint8Array<ArrayBuffer> =>
  (bytes.buffer instanceof ArrayBuffer ? bytes : bytes.slice()) as Uint8Array<ArrayBuffer>;

/** For texts up to this length, a loop is faster than asking the browser. */
const SHORT = 24;

export function decodeUtf8(bytes: Uint8Array, start: number, end: number): string {
  if (end - start <= SHORT) {
    let text = '';
    let index = start;
    for (; index < end; index++) {
      const code = bytes[index]!;
      if (code > 127) break;
      text += fromCharCode(code);
    }
    if (index === end) return text;
  }
  return utf8.decode(own(bytes.subarray(start, end)));
}

const CHUNK = 8192;

export function decodeLatin1(bytes: Uint8Array, start: number, end: number): string {
  if (end - start <= CHUNK) return applyFromCharCode(null, bytes.subarray(start, end));
  const parts: string[] = [];
  for (let at = start; at < end; at += CHUNK) parts.push(applyFromCharCode(null, bytes.subarray(at, Math.min(at + CHUNK, end))));
  return parts.join('');
}

export function decodeAscii(bytes: Uint8Array, start: number, end: number): string {
  const part = bytes.slice(start, end);
  for (let index = 0; index < part.length; index++) part[index]! &= 127;
  return decodeLatin1(part, 0, part.length);
}

export function decodeUcs2(bytes: Uint8Array, start: number, end: number): string {
  const length = (end - start) >> 1;
  if (length > SHORT) {
    // The browser would replace halves of characters, and Node keeps them.
    const text = utf16.decode(own(bytes.subarray(start, start + 2 * length)));
    if (!text.includes('\ufffd')) return text;
  }
  const parts: string[] = [];
  for (let at = 0; at < length; at += CHUNK) {
    const codes = new Uint16Array(Math.min(CHUNK, length - at));
    for (let index = 0; index < codes.length; index++) {
      const from = start + 2 * (at + index);
      codes[index] = bytes[from]! | (bytes[from + 1]! << 8);
    }
    parts.push(applyFromCharCode(null, codes));
  }
  return parts.join('');
}

const HEX = Array.from({ length: 256 }, (_, value) => value.toString(16).padStart(2, '0'));

/** Newer browsers can do this by themselves. */
interface Codes {
  toHex?(): string;
  toBase64?(options?: { alphabet?: string; omitPadding?: boolean }): string;
  setFromBase64?(text: string, options?: { alphabet?: string }): { read: number; written: number };
}

export function decodeHex(bytes: Uint8Array, start: number, end: number): string {
  const part = bytes.subarray(start, end);
  const { toHex } = part as Codes;
  if (toHex && part.length > SHORT) return toHex.call(part);
  let text = '';
  for (let index = 0; index < part.length; index++) text += HEX[part[index]!];
  return text;
}

const STANDARD = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const FOR_URLS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

export function decodeBase64(bytes: Uint8Array, start: number, end: number, isForUrls = false): string {
  const part = bytes.subarray(start, end);
  const { toBase64 } = part as Codes;
  if (toBase64) return toBase64.call(part, isForUrls ? { alphabet: 'base64url', omitPadding: true } : undefined);
  const alphabet = isForUrls ? FOR_URLS : STANDARD;
  const parts: string[] = [];
  let text = '';
  for (let at = 0; at < part.length; at += 3) {
    const left = part.length - at;
    const bits = (part[at]! << 16) | ((part[at + 1] ?? 0) << 8) | (part[at + 2] ?? 0);
    text += alphabet[bits >> 18]! + alphabet[(bits >> 12) & 63]!;
    if (left > 1) text += alphabet[(bits >> 6) & 63]!;
    else if (!isForUrls) text += '=';
    if (left > 2) text += alphabet[bits & 63]!;
    else if (!isForUrls) text += '=';
    if (text.length > CHUNK) {
      parts.push(text);
      text = '';
    }
  }
  parts.push(text);
  return parts.join('');
}

/** Turns a part of some bytes into text. */
export function decode(bytes: Uint8Array, start: number, end: number, encoding: number): string {
  if (end <= start) return '';
  switch (encoding) {
    case Encoding.Ascii: return decodeAscii(bytes, start, end);
    case Encoding.Latin1: return decodeLatin1(bytes, start, end);
    case Encoding.Ucs2: return decodeUcs2(bytes, start, end);
    case Encoding.Hex: return decodeHex(bytes, start, end);
    case Encoding.Base64: return decodeBase64(bytes, start, end);
    case Encoding.Base64Url: return decodeBase64(bytes, start, end, true);
    default: return decodeUtf8(bytes, start, end);
  }
}

// --- Writing. Each function returns how many bytes it has written. -----------------------------------------

export function utf8Length(text: string): number {
  const { length } = text;
  let size = length;
  for (let index = 0; index < length; index++) {
    const code = text.charCodeAt(index);
    if (code < 0x80) continue;
    size += code < 0x800 ? 1 : 2;
    // Two halves together take four bytes, and each of them alone three.
    if (code >= 0xd800 && code < 0xdc00 && index + 1 < length) {
      const next = text.charCodeAt(index + 1);
      if (next >= 0xdc00 && next < 0xe000) index++;
    }
  }
  return size;
}

export function writeUtf8(bytes: Uint8Array, text: string, start: number, size: number): number {
  const { length } = text;
  if (length <= SHORT && length <= size) {
    let index = 0;
    for (; index < length; index++) {
      const code = text.charCodeAt(index);
      if (code > 127) break;
      bytes[start + index] = code;
    }
    if (index === length) return length;
  }
  const target = bytes.subarray(start, start + size);
  if (target.buffer instanceof ArrayBuffer) return encoder.encodeInto(text, target).written;
  const copy = new Uint8Array(size);
  const { written } = encoder.encodeInto(text, copy);
  target.set(copy.subarray(0, written));
  return written;
}

export function writeLatin1(bytes: Uint8Array, text: string, start: number, size: number): number {
  const length = Math.min(text.length, size);
  for (let index = 0; index < length; index++) bytes[start + index] = text.charCodeAt(index);
  return length;
}

export function writeUcs2(bytes: Uint8Array, text: string, start: number, size: number): number {
  const length = Math.min(text.length, size >> 1);
  for (let index = 0; index < length; index++) {
    const code = text.charCodeAt(index);
    bytes[start + 2 * index] = code;
    bytes[start + 2 * index + 1] = code >> 8;
  }
  return 2 * length;
}

const HEX_VALUES = new Int8Array(128).fill(-1);
for (let value = 0; value < 16; value++) {
  HEX_VALUES[value.toString(16).charCodeAt(0)] = value;
  HEX_VALUES[value.toString(16).toUpperCase().charCodeAt(0)] = value;
}

/** Ends at the first character that is no digit. */
export function writeHex(bytes: Uint8Array, text: string, start: number, size: number): number {
  const length = Math.min(text.length >> 1, size);
  for (let index = 0; index < length; index++) {
    const high = HEX_VALUES[text.charCodeAt(2 * index)] ?? -1;
    const low = HEX_VALUES[text.charCodeAt(2 * index + 1)] ?? -1;
    if (high < 0 || low < 0) return index;
    bytes[start + index] = (high << 4) | low;
  }
  return length;
}

const BASE64_VALUES = new Int8Array(128).fill(-1);
for (let value = 0; value < 64; value++) {
  BASE64_VALUES[STANDARD.charCodeAt(value)] = value;
  BASE64_VALUES[FOR_URLS.charCodeAt(value)] = value;
}

const EQUALS = 61;

/** Takes both alphabets, skips everything that belongs to neither, and ends at the first `=`. */
export function writeBase64(bytes: Uint8Array, text: string, start: number, size: number): number {
  const { length } = text;
  if (length > SHORT && (bytes as Codes).setFromBase64) {
    const alphabet = text.includes('-') || text.includes('_') ? 'base64url' : 'base64';
    try {
      return (bytes.subarray(start, start + size) as Codes).setFromBase64!(text, { alphabet }).written;
    } catch {
      // The engine is stricter than Node. What it has written already is the same.
    }
  }
  const end = start + size;
  let to = start;
  let bits = 0;
  let count = 0;
  for (let index = 0; index < length && to < end; index++) {
    const code = text.charCodeAt(index);
    const value = BASE64_VALUES[code] ?? -1;
    if (value < 0) {
      if (code === EQUALS) break;
      continue;
    }
    bits = (bits << 6) | value;
    count += 6;
    if (count >= 8) {
      count -= 8;
      bytes[to++] = bits >> count;
      bits &= (1 << count) - 1;
    }
  }
  return to - start;
}

/** Writes text into some bytes, as much as fits. */
export function write(bytes: Uint8Array, text: string, start: number, size: number, encoding: number): number {
  switch (encoding) {
    case Encoding.Ascii:
    case Encoding.Latin1: return writeLatin1(bytes, text, start, size);
    case Encoding.Ucs2: return writeUcs2(bytes, text, start, size);
    case Encoding.Hex: return writeHex(bytes, text, start, size);
    case Encoding.Base64:
    case Encoding.Base64Url: return writeBase64(bytes, text, start, size);
    default: return writeUtf8(bytes, text, start, size);
  }
}

/** The bytes of a text. */
export function encode(text: string, encoding: number = Encoding.Utf8): Uint8Array<ArrayBuffer> {
  if (encoding === Encoding.Utf8 || encoding === Encoding.Buffer) return encoder.encode(text);
  const size = encoding === Encoding.Ucs2 ? 2 * text.length : text.length;
  const bytes = new Uint8Array(size);
  const written = write(bytes, text, 0, size, encoding);
  return written === size ? bytes : bytes.subarray(0, written);
}

const isView = ArrayBuffer.isView as (value: unknown) => value is ArrayBufferView;
const prototypeOf = Object.getPrototypeOf;
const plain = Uint8Array.prototype;

/**
 * The bytes behind any of these, as an array with the methods of the language. A `Buffer` has others: its `slice` does
 * not copy, and its `indexOf` leads back to our own.
 */
export function bytesOf(value: ArrayBufferView | ArrayBufferLike): Uint8Array {
  if (prototypeOf(value) === plain) return value as Uint8Array;
  return isView(value) ? new Uint8Array(value.buffer, value.byteOffset, value.byteLength) : new Uint8Array(value);
}
