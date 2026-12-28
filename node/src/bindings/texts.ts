// `internalBinding` of `encoding_binding` and `icu`: encoding_binding.cc and node_i18n.cc.

import { codedError } from '../failures.ts';
import { Decoder, Encoder } from '../natives.ts';
import { toUnicode } from '../punycode.ts';
import { bytesOf, decode, decodeUtf8, encode, parseEncoding } from '../text.ts';
import { makeUrl } from './url.ts';

const encoder = new Encoder();
const encodeIntoResults = new Uint32Array(2);

const asBytes = (value: unknown): Uint8Array => {
  if (value instanceof ArrayBuffer || value instanceof SharedArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) return bytesOf(value);
  throw codedError(TypeError, 'ERR_INVALID_ARG_TYPE',
    'The "list" argument must be an instance of SharedArrayBuffer, ArrayBuffer or ArrayBufferView.');
};

const strict = new Decoder('utf-8', { fatal: true, ignoreBOM: true });

/** The browser does not read text from memory that several threads share. */
const own = (bytes: Uint8Array): Uint8Array<ArrayBuffer> =>
  (bytes.buffer instanceof ArrayBuffer ? bytes : bytes.slice()) as Uint8Array<ArrayBuffer>;

function decodeUTF8(input: unknown, ignoresMark: boolean, isFatal: boolean): string {
  let bytes = asBytes(input);
  if (!ignoresMark && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) bytes = bytes.subarray(3);
  if (!isFatal) return decodeUtf8(own(bytes), 0, bytes.length);
  try {
    return strict.decode(own(bytes));
  } catch {
    throw invalid('utf-8');
  }
}

const invalid = (encoding: string) => codedError(TypeError, 'ERR_ENCODING_INVALID_ENCODED_DATA',
  `The encoded data was not valid for encoding ${encoding}`);

export const makeEncoding = () => ({
  encodeInto(source: string, target: Uint8Array) {
    const isShared = target.buffer instanceof SharedArrayBuffer;
    const to = isShared ? new Uint8Array(target.length) : target as Uint8Array<ArrayBuffer>;
    const { read, written } = encoder.encodeInto(source, to);
    if (isShared) target.set(to.subarray(0, written));
    encodeIntoResults[0] = read;
    encodeIntoResults[1] = written;
  },
  encodeUtf8String: (text: string) => encoder.encode(text),
  decodeUTF8,
  toASCII: makeUrl().domainToASCII,
  toUnicode,
  encodeIntoResults,
});

const Flag = { Flush: 1, Fatal: 2, IgnoreMark: 4 } as const;

/** How many columns of a terminal a letter takes. */
function widthOf(code: number): number {
  if ((code <= 0x1f) || (code >= 0x7f && code <= 0x9f) || (code >= 0x300 && code <= 0x36f)
    || (code >= 0x200b && code <= 0x200f) || (code >= 0x20d0 && code <= 0x20ff) || (code >= 0xfe00 && code <= 0xfe0f)
    || (code >= 0xfe20 && code <= 0xfe2f) || (code >= 0xe0100 && code <= 0xe01ef)) return 0;
  const isWide = code >= 0x1100 && (code <= 0x115f || code === 0x2329 || code === 0x232a
    || (code >= 0x2e80 && code <= 0x3247 && code !== 0x303f) || (code >= 0x3250 && code <= 0x4dbf)
    || (code >= 0x4e00 && code <= 0xa4c6) || (code >= 0xa960 && code <= 0xa97c) || (code >= 0xac00 && code <= 0xd7a3)
    || (code >= 0xf900 && code <= 0xfaff) || (code >= 0xfe10 && code <= 0xfe19) || (code >= 0xfe30 && code <= 0xfe6b)
    || (code >= 0xff01 && code <= 0xff60) || (code >= 0xffe0 && code <= 0xffe6) || (code >= 0x1b000 && code <= 0x1b001)
    || (code >= 0x1f200 && code <= 0x1f251) || (code >= 0x1f300 && code <= 0x1f64f) || (code >= 0x1f900 && code <= 0x1f9ff)
    || (code >= 0x20000 && code <= 0x3fffd));
  return isWide || /\p{Emoji_Presentation}/u.test(String.fromCodePoint(code)) ? 2 : 1;
}

export const makeIcu = () => ({
  getStringWidth: (text: string) => Array.from(text).reduce((sum, letter) => sum + widthOf(letter.codePointAt(0)!), 0),
  icuErrName: () => 'U_ILLEGAL_ARGUMENT_ERROR',
  transcode(source: Uint8Array, from: string, to: string) {
    const text = decode(source, 0, source.length, parseEncoding(from));
    const encoded = encode(typeof text === 'string' ? text : '', parseEncoding(to));
    // What a target cannot express becomes a question mark.
    if (/^(ascii|latin1|binary)$/i.test(to)) {
      Array.from(text as string).forEach((letter, index) => {
        if (letter.codePointAt(0)! > (to === 'ascii' ? 0x7f : 0xff)) encoded[index] = 63;
      });
    }
    return Object.setPrototypeOf(encoded, (globalThis as any).Buffer.prototype);
  },
  getConverter(encoding: string, flags: number) {
    try {
      return new Decoder(encoding, { fatal: Boolean(flags & Flag.Fatal), ignoreBOM: Boolean(flags & Flag.IgnoreMark) });
    } catch {
      return undefined;
    }
  },
  decode(converter: TextDecoder, input: unknown, flags: number, encoding: string) {
    try {
      return converter.decode(own(asBytes(input)), { stream: !(flags & Flag.Flush) });
    } catch {
      throw invalid(encoding);
    }
  },
  hasConverter(encoding: string) {
    try {
      return Boolean(new Decoder(encoding));
    } catch {
      return false;
    }
  },
});
