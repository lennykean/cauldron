// Hashes, with or without a key: crypto_hash.cc and crypto_hmac.cc.

import { makeDigest, type Digest } from '../digests.ts';
import { description } from '../environment.ts';
import { alone, call, cryptoError, Owner, takeBytes, takeError } from '../openssl.ts';
import { bytesOf, decode, encode, Encoding, parseEncoding } from '../text.ts';
import { asBuffer } from './buffer.ts';
import { cryptoFailure } from './crypto-errors.ts';
import { Job } from './jobs.ts';
import { areSame, secretOf, type KeyObjectHandle } from './keys.ts';

const constants = description.bindings.crypto;

/** The bytes of a text or a buffer. */
export const input = (data: unknown, encoding?: unknown): Uint8Array =>
  (typeof data === 'string' ? encode(data, parseEncoding(encoding)) : bytesOf(data as ArrayBufferView));

/** Bytes as a buffer, or as a text if somebody wants that. */
export function output(bytes: Uint8Array, encoding: unknown): unknown {
  const kind = encoding === undefined || encoding === null || encoding === 'buffer' ? Encoding.Buffer : parseEncoding(encoding, Encoding.Buffer);
  return kind === Encoding.Buffer ? asBuffer(bytes.slice()) : decode(bytes, 0, bytes.length, kind);
}

// --- Hash functions ---------------------------------------------------------------------------------------------------

/** What `Digest` of digests.ts can do, for all hash functions. */
interface Hasher {
  readonly size: number;
  readonly blockSize: number;
  update(bytes: Uint8Array): void;
  digest(size?: number): Uint8Array;
  copy(): Hasher;
}

const owner = new Owner('EVP_MD_CTX_free');

/** One that OpenSSL computes. */
class OtherHasher implements Hasher {
  readonly name: string;
  readonly size: number;
  readonly #context: number;

  constructor(name: string, size: number, other = 0) {
    this.name = name;
    this.size = size;
    this.#context = call('digest_new', name, other);
    if (!this.#context) throw cryptoError(takeError());
    owner.own(this, this.#context);
  }

  get blockSize(): number {
    return call('digest_block', this.name);
  }
  update(bytes: Uint8Array): void {
    call('EVP_DigestUpdate', this.#context, bytes);
  }
  digest(size = this.size): Uint8Array {
    const bytes = takeBytes(call('digest_end', this.#context, size));
    if (!bytes) throw cryptoError(takeError());
    return bytes;
  }
  copy(): Hasher {
    return new OtherHasher(this.name, this.size, this.#context);
  }
}

/** The common ones are in JavaScript, because most programs need one of them, and only few need OpenSSL. */
function findHasher(name: string): Hasher | undefined {
  const common = makeDigest(name);
  if (common) return common;
  const size = call('digest_size', name);
  return size < 0 ? undefined : alone(() => new OtherHasher(name, size || usualSize(name)));
}

/** What functions return that could return as much as somebody wants. */
const usualSize = (name: string): number => ({ shake128: 16, shake256: 32 })[name.toLowerCase()] ?? 0;

/** Whether there is such a hash function. */
export const hasDigest = (name: string): boolean => makeDigest(name) !== undefined || call('digest_size', name) >= 0;

export function checkDigest(name: string, text = `Invalid digest: ${name}`): string {
  if (!hasDigest(name)) throw cryptoFailure('CRYPTO_INVALID_DIGEST', text);
  return name;
}

export function makeHasher(name: string): Hasher {
  const hasher = findHasher(name);
  if (!hasher) throw new Error('Digest method not supported');
  return hasher;
}

/** `EVP_R_NOT_XOF_OR_INVALID_LENGTH` in the library `ERR_LIB_EVP`. */
const NOT_XOF = 0x0300_00b2;

/** Only some functions can return as much as somebody wants. */
function digestOf(hasher: Hasher, size: number): Uint8Array {
  if (size === hasher.size) return hasher.digest();
  if (hasher instanceof OtherHasher) return alone(() => hasher.digest(size));
  throw alone(() => cryptoError(NOT_XOF));
}

/** What cSHAKE puts in front of the data. OpenSSL does not have it, and without it the hash would be another one. */
function refuseNames(names: unknown[]): void {
  if (names.some((name) => name !== undefined && name !== null && bytesOf(name as ArrayBufferView).length > 0)) {
    throw new Error('cSHAKE with a name is not part of the Node of Cauldron yet');
  }
}

export class Hash {
  readonly #hasher: Hasher;
  readonly #size: number;
  #result: Uint8Array | undefined;

  constructor(algorithm: string | Hash, size: number | undefined, _id?: number, _cache?: object, ...names: unknown[]) {
    refuseNames(names);
    this.#hasher = typeof algorithm === 'string' ? makeHasher(algorithm) : algorithm.#hasher.copy();
    this.#size = size ?? this.#hasher.size;
    if (this.#size !== this.#hasher.size) digestOf(this.#hasher.copy(), this.#size);
  }

  update(data: unknown, encoding?: unknown): boolean {
    this.#hasher.update(input(data, encoding));
    return true;
  }

  digest(encoding?: unknown): unknown {
    this.#result ??= digestOf(this.#hasher, this.#size);
    return output(this.#result, encoding);
  }
}

export class HashJob extends Job {
  readonly #name: string;
  readonly #data: Uint8Array;
  readonly #bits: number | undefined;

  constructor(mode: number, name: string, data: ArrayBufferView | ArrayBuffer, bits?: number, ...names: unknown[]) {
    super('HASHREQUEST', mode);
    refuseNames(names);
    this.#name = checkDigest(name);
    this.#data = bytesOf(data).slice();
    this.#bits = bits;
  }

  protected work(): ArrayBuffer {
    const hasher = makeHasher(this.#name);
    hasher.update(this.#data);
    return digestOf(hasher, this.#bits === undefined ? hasher.size : this.#bits >>> 3).slice().buffer as ArrayBuffer;
  }
}

export function oneShotDigest(
  name: string, _id: number, _cache: object, data: unknown, encoding: string, _encodingId?: number, size?: number, ...names: unknown[]
): unknown {
  refuseNames(names);
  const hasher = makeHasher(name);
  hasher.update(input(data, 'utf8'));
  return output(digestOf(hasher, size ?? hasher.size), encoding);
}

// --- With a key -----------------------------------------------------------------------------------------------------------

/** The hash of a hash with a key in front of both. */
class Keyed {
  readonly #inner: Hasher;
  readonly #outer: Hasher;

  constructor(name: string, secret: Uint8Array) {
    const inner = findHasher(name);
    if (!inner) throw cryptoFailure('CRYPTO_INVALID_DIGEST', `Invalid digest: ${name}`);
    const outer = inner.copy();
    if (secret.length > inner.blockSize) {
      const short = inner.copy();
      short.update(secret);
      secret = short.digest();
    }
    const pad = (byte: number) => {
      const block = new Uint8Array(inner.blockSize);
      block.set(secret);
      return block.map((value) => value ^ byte);
    };
    inner.update(pad(0x36));
    outer.update(pad(0x5c));
    this.#inner = inner;
    this.#outer = outer;
  }

  update(bytes: Uint8Array): void {
    this.#inner.update(bytes);
  }

  digest(): Uint8Array {
    this.#outer.update(this.#inner.digest());
    return this.#outer.digest();
  }
}

export class Hmac {
  #keyed: Keyed | undefined;

  init(name: string, key: unknown): void {
    this.#keyed = new Keyed(name, secretOf(key));
  }

  update(data: unknown, encoding?: unknown): boolean {
    this.#keyed!.update(input(data, encoding));
    return true;
  }

  digest(encoding?: unknown): unknown {
    const bytes = this.#keyed?.digest() ?? new Uint8Array(0);
    this.#keyed = undefined;
    return output(bytes, encoding);
  }
}

export class HmacJob extends Job {
  readonly #act: () => Uint8Array;
  readonly #signature: Uint8Array | undefined;

  constructor(mode: number, way: number, name: string, key: KeyObjectHandle, data: ArrayBufferView, signature?: ArrayBufferView) {
    super('SIGNREQUEST', mode);
    checkDigest(name);
    const bytes = bytesOf(data).slice();
    this.#signature = way === constants.kSignJobModeVerify ? bytesOf(signature!).slice() : undefined;
    this.#act = () => {
      const keyed = new Keyed(name, secretOf(key));
      keyed.update(bytes);
      return keyed.digest();
    };
  }

  protected work(): unknown {
    const bytes = this.#act();
    return this.#signature ? areSame(bytes, this.#signature) : bytes.slice().buffer;
  }
}
