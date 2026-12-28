// `crypto`: what works at once. The browser's own functions for hashes return promises.

import { Buffer } from 'buffer';
import { md5, sha1 } from '@noble/hashes/legacy.js';
import { sha256, sha384, sha512 } from '@noble/hashes/sha2.js';
import { hmac } from '@noble/hashes/hmac.js';

const algorithms = { md5, sha1, sha256, sha384, sha512 };
type Name = keyof typeof algorithms;

function algorithm(name: string): (typeof algorithms)[Name] {
  const found = algorithms[name.toLowerCase().replace('-', '') as Name];
  if (!found) throw new Error('Digest method not supported');
  return found;
}

interface State {
  update(data: Uint8Array): unknown;
  digest(): Uint8Array;
}

class Hash {
  readonly #state: State;

  constructor(state: State) {
    this.#state = state;
  }

  update(data: string | Uint8Array, encoding?: BufferEncoding): this {
    this.#state.update(typeof data === 'string' ? Buffer.from(data, encoding) : new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
    return this;
  }

  digest(encoding?: BufferEncoding): string | Buffer {
    const result = Buffer.from(this.#state.digest());
    return encoding ? result.toString(encoding) : result;
  }
}

export const createHash = (name: string) => new Hash(algorithm(name).create());
export const createHmac = (name: string, key: string | Uint8Array) => new Hash(hmac.create(algorithm(name), typeof key === 'string' ? Buffer.from(key) : key));
export const getHashes = () => Object.keys(algorithms);

export function randomBytes(size: number, callback?: (error: null, bytes: Buffer) => void): Buffer {
  const bytes = randomFillSync(Buffer.alloc(size));
  if (callback) queueMicrotask(() => callback(null, bytes));
  return bytes;
}

export function randomFillSync<T extends Uint8Array>(bytes: T, offset = 0, size = bytes.length - offset): T {
  // The browser fills at most 64 KB at once.
  for (let at = offset; at < offset + size; at += 65536) globalThis.crypto.getRandomValues(new Uint8Array(bytes.buffer as ArrayBuffer, bytes.byteOffset + at, Math.min(65536, offset + size - at)));
  return bytes;
}

export function randomInt(...args: number[]): number {
  const [least, most] = args.length > 1 ? (args as [number, number]) : [0, args[0]!];
  const [high, low] = globalThis.crypto.getRandomValues(new Uint32Array(2));
  // 53 bits, as many as a number has.
  const part = ((high! >>> 5) * 2 ** 26 + (low! >>> 6)) / 2 ** 53;
  return least + Math.floor(part * (most - least));
}

/** The browser only has its own one for pages that it trusts, and extensions run in a sandbox. */
export function randomUUID(): string {
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  return Array.from(bytes, (byte, at) => ([4, 6, 8, 10].includes(at) ? '-' : '') + byte.toString(16).padStart(2, '0')).join('');
}
export function timingSafeEqual(one: Uint8Array, other: Uint8Array): boolean {
  return one.length === other.length && one.every((byte, at) => byte === other[at]);
}
export const webcrypto = globalThis.crypto;
export const constants = {};

export default { createHash, createHmac, getHashes, randomBytes, randomFillSync, randomInt, randomUUID, timingSafeEqual, webcrypto, constants };
