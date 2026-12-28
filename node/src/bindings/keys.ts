// Keys: `KeyObjectHandle`, and what stands behind `KeyObject` and `CryptoKey`. crypto_keys.cc in Node.

import { description, environment } from '../environment.ts';
import { codedError } from '../failures.ts';
import { alone, asLatin1, asUtf8, call, constantText, cryptoError, NOTHING, openssl, Owner, takeBytes, takeParts } from '../openssl.ts';
import { bytesOf, decode, encode, Encoding } from '../text.ts';
import { asBuffer } from './buffer.ts';
import { cryptoFailure } from './crypto-errors.ts';
import { bufferOr } from './jobs.ts';
import { Shared } from './messages.ts';

const constants = description.bindings.crypto;
const { kKeyTypeSecret, kKeyTypePublic, kKeyTypePrivate, kKeyFormatPEM, kKeyFormatJWK, kKeyFormatRawPublic, kKeyFormatRawPrivate } = constants;

// --- What a key is ----------------------------------------------------------------------------------------------------

/** The kinds that Node has a name for, in the order of `key_kind`. */
const KINDS = ['rsa', 'rsa-pss', 'dsa', 'dh', 'ec', 'ed25519', 'ed448', 'x25519', 'x448'];
/** Those that are nothing but a few bytes, with the names of OpenSSL and of JWK. */
const RAW_KINDS: Record<string, string> = { ed25519: 'Ed25519', ed448: 'Ed448', x25519: 'X25519', x448: 'X448' };

const owner = new Owner('EVP_PKEY_free');

/** A public or a private key in the memory of OpenSSL. */
export class Key {
  readonly address: number;

  /** It owns the key from now on. */
  constructor(address: number) {
    this.address = address;
    owner.own(this, address);
  }

  get kind(): string | undefined {
    return KINDS[call('key_kind', this.address)];
  }
  is(...kinds: string[]): boolean {
    const { kind } = this;
    return kind !== undefined && kinds.includes(kind);
  }
}

interface KeyData {
  readonly type: number;
  readonly secret?: Uint8Array;
  readonly key?: Key;
}

let dataOf: (handle: KeyObjectHandle) => KeyData;
export let makeHandle: (data: KeyData) => KeyObjectHandle;

/** The bytes of a secret key, or of a buffer. */
export const secretOf = (value: unknown): Uint8Array =>
  (value instanceof KeyObjectHandle ? dataOf(value).secret! : bytesOf(value as ArrayBufferView));

/** The public or private key behind a handle. */
export const keyOf = (handle: KeyObjectHandle): Key => dataOf(handle).key!;

/** Takes as long for bytes that are different at the start as for those that are different at the end. */
export function areSame(one: Uint8Array, other: Uint8Array): boolean {
  if (one.length !== other.length) return false;
  let difference = 0;
  for (let index = 0; index < one.length; index++) difference |= one[index]! ^ other[index]!;
  return difference === 0;
}

const pair = (key: number, isPrivate: boolean): KeyData => ({ type: isPrivate ? kKeyTypePrivate : kKeyTypePublic, key: new Key(key) });

// --- Reading keys ---------------------------------------------------------------------------------------------------------

/** How `lib/` describes a key: what it is, its format, its form, its password, and the name of a curve. */
export type KeyArguments = readonly [data: unknown, format?: unknown, form?: unknown, password?: unknown, curve?: unknown];

const dataBytes = (data: unknown): Uint8Array => (typeof data === 'string' ? encode(data) : bytesOf(data as ArrayBufferView));

/** What can sign or decrypt. */
export function readPrivate(given: KeyArguments): KeyData {
  const [data, format, form, password] = given;
  return known(given) ?? parsePrivate(dataBytes(data), format === kKeyFormatPEM, form, password);
}

/** What can verify or encrypt, which a private key can as well. */
export function readPublic(given: KeyArguments): KeyData {
  const [data, format, form, password] = given;
  const found = known(given);
  if (found) return found;
  const bytes = dataBytes(data);
  const isPem = format === kKeyFormatPEM;
  const isPrivate = !isPem && (form === constants.kKeyEncodingPKCS8 || form === constants.kKeyEncodingSEC1
    || (form !== constants.kKeyEncodingSPKI && call('key_is_private_pkcs1', bytes) !== 0));
  if (!isPrivate) {
    const key = call('key_parse_public', bytes, Number(isPem), Number(form ?? 0));
    if (key) return pair(key, false);
    if (!isPem) throw cryptoError(0, 'Failed to read asymmetric key');
  }
  return parsePrivate(bytes, isPem, form, password);
}

/** Everything that needs no parser of OpenSSL. */
function known([data, format, form, , curve]: KeyArguments): KeyData | undefined {
  if (data instanceof KeyObjectHandle) return dataOf(data);
  switch (format) {
    case kKeyFormatJWK: return importJwk(data as Jwk);
    case kKeyFormatRawPublic: case kKeyFormatRawPrivate: case constants.kKeyFormatRawSeed:
      return importRaw(bytesOf(data as ArrayBufferView), format as number, form as string, curve as string);
    case constants.kKeyFormatStore: throw new Error('Keys from a store of OpenSSL are not part of the Node of Cauldron yet');
    default: return undefined;
  }
}

function parsePrivate(bytes: Uint8Array, isPem: boolean, form: unknown, password: unknown): KeyData {
  const hasPassword = password !== undefined && password !== null;
  const key = call('key_parse_private', bytes, Number(isPem), Number(form ?? 0), hasPassword ? bytesOf(password as ArrayBufferView) : NOTHING, Number(hasPassword));
  if (key) return pair(key, true);
  if (!hasPassword && call('key_wants_password')) throw cryptoFailure('MISSING_PASSPHRASE', 'Passphrase required for encrypted key');
  throw cryptoError(openssl().run.ERR_peek_error() >>> 0, 'Failed to read private key');
}

function importRaw(bytes: Uint8Array, format: number, kind: string, curveName: string): KeyData {
  const isPrivate = format !== kKeyFormatRawPublic;
  if (!KINDS.includes(kind)) throw cryptoFailure('INVALID_ARG_VALUE', `Invalid asymmetricKeyType: ${kind}`);
  const isCurve = kind === 'ec';
  if ((!isCurve && !Object.hasOwn(RAW_KINDS, kind)) || format === constants.kKeyFormatRawSeed) throw cryptoFailure('CRYPTO_INCOMPATIBLE_KEY_OPTIONS');
  const key = isCurve ? importRawCurve(findCurve(curveName), bytes, isPrivate) : call('key_from_raw', RAW_KINDS[kind], bytes, Number(isPrivate));
  if (!key) throw cryptoFailure('INVALID_ARG_VALUE', 'Invalid key data');
  return pair(key, isPrivate);
}

/** `point_conversion_form_t` */
export const UNCOMPRESSED = 4;

export function findCurve(name: string): number {
  const curve = call('curve_find', name);
  if (!curve) throw cryptoFailure('CRYPTO_INVALID_CURVE');
  return curve;
}

function importRawCurve(curve: number, bytes: Uint8Array, isPrivate: boolean): number {
  if (!isPrivate) {
    const point = takeBytes(call('curve_convert', curve, bytes, UNCOMPRESSED));
    return point ? call('key_from_ec', curve, point, NOTHING) : 0;
  }
  if (bytes.length !== call('curve_size', curve)) return 0;
  const point = takeBytes(call('curve_public', curve, bytes, UNCOMPRESSED));
  return point ? call('key_from_ec', curve, point, bytes) : 0;
}

// --- JSON Web Keys ----------------------------------------------------------------------------------------------------------

type Jwk = Record<string, unknown>;

const fromBase64 = (text: unknown): Uint8Array => encode(text as string, Encoding.Base64Url);
const toBase64 = (bytes: Uint8Array): string => decode(bytes, 0, bytes.length, Encoding.Base64Url);

/** The names of curves in a JWK, for those of OpenSSL. */
const JWK_CURVES: Record<string, string> = { prime256v1: 'P-256', secp256k1: 'secp256k1', secp384r1: 'P-384', secp521r1: 'P-521' };
/** The numbers of a key for RSA, with their names in OpenSSL. */
const RSA_NUMBERS = [
  ['n', 'n'], ['e', 'e'], ['d', 'd'], ['p', 'rsa-factor1'], ['q', 'rsa-factor2'], ['dp', 'rsa-exponent1'], ['dq', 'rsa-exponent2'], ['qi', 'rsa-coefficient1'],
] as const;

const invalidJwk = (text: string): Error => cryptoFailure('CRYPTO_INVALID_JWK', text);

/** Takes fields that all have to be texts. Only `optional` may be missing, and says whether the key is a private one. */
function fieldsOf(jwk: Jwk, names: string[], optional: string, kind: string): Record<string, string | undefined> {
  const fields = Object.fromEntries([...names, optional].map((name) => [name, jwk[name]]));
  for (const [name, value] of Object.entries(fields)) {
    if (typeof value !== 'string' && !(name === optional && value === undefined)) throw invalidJwk(`Invalid JWK ${kind} key`);
  }
  return fields as Record<string, string | undefined>;
}

function importJwk(jwk: Jwk): KeyData {
  const { kty } = jwk;
  if (typeof kty !== 'string') throw invalidJwk('Invalid JWK format');
  switch (kty) {
    case 'RSA': return importRsa(jwk);
    case 'EC': return importEc(jwk);
    case 'OKP': return importOkp(jwk);
    default: throw invalidJwk(`${kty} is not a supported JWK key type`);
  }
}

function importRsa(jwk: Jwk): KeyData {
  const { d } = fieldsOf(jwk, ['n', 'e'], 'd', 'RSA');
  // A key of more than two primes has `oth`. Nobody makes such keys.
  if (jwk.oth !== undefined) throw invalidJwk('Invalid JWK RSA key');
  const names = RSA_NUMBERS.slice(0, d === undefined ? 2 : undefined).map(([name]) => name);
  const numbers = names.map((name) => jwk[name]);
  if (numbers.some((number) => typeof number !== 'string')) throw invalidJwk('Invalid JWK RSA key');
  const key = call('key_from_rsa', asParts(numbers.map(fromBase64)));
  if (!key) throw invalidJwk('Invalid JWK RSA key');
  return pair(key, d !== undefined);
}

/** A list as `takeParts` reads it. */
function asParts(parts: Uint8Array[]): Uint8Array {
  const all = new Uint8Array(parts.reduce((sum, part) => sum + 4 + part.length, 0));
  const view = new DataView(all.buffer);
  let at = 0;
  for (const part of parts) {
    view.setInt32(at, part.length, true);
    all.set(part, at + 4);
    at += 4 + part.length;
  }
  return all;
}

/** A number with `size` bytes, or nothing if it is larger. */
function padded(bytes: Uint8Array, size: number): Uint8Array | undefined {
  const start = bytes.findIndex((byte) => byte !== 0);
  const digits = start < 0 ? NOTHING : bytes.subarray(start);
  if (digits.length > size) return undefined;
  const all = new Uint8Array(size);
  all.set(digits, size - digits.length);
  return all;
}

function importEc(jwk: Jwk): KeyData {
  if (typeof jwk.crv !== 'string') throw invalidJwk('Invalid JWK EC key');
  const curve = findCurve(jwk.crv);
  const { x, y, d } = fieldsOf(jwk, ['x', 'y'], 'd', 'EC');
  const width = call('curve_width', curve);
  const [left, right] = [padded(fromBase64(x), width), padded(fromBase64(y), width)];
  const point = left && right && new Uint8Array([UNCOMPRESSED, ...left, ...right]);
  const secret = d === undefined ? NOTHING : padded(fromBase64(d), call('curve_size', curve));
  // The point has to be on the curve. That of a private key has to be the one that belongs to it.
  const expected = point && secret && takeBytes(secret.length ? call('curve_public', curve, secret, UNCOMPRESSED) : call('curve_convert', curve, point, UNCOMPRESSED));
  const key = expected && areSame(expected, point) ? call('key_from_ec', curve, point, secret) : 0;
  if (!key) throw invalidJwk('Invalid JWK EC key');
  return pair(key, d !== undefined);
}

function importOkp(jwk: Jwk): KeyData {
  const { crv, x, d } = fieldsOf(jwk, ['crv', 'x'], 'd', 'OKP');
  const isPrivate = d !== undefined;
  const key = Object.values(RAW_KINDS).includes(crv!) ? call('key_from_raw', crv, fromBase64(isPrivate ? d : x), Number(isPrivate)) : 0;
  if (!key) throw invalidJwk('Invalid JWK OKP key');
  const data = pair(key, isPrivate);
  if (isPrivate && !areSame(takeBytes(call('key_raw', key, 0)) ?? NOTHING, fromBase64(x))) throw invalidJwk('Invalid JWK OKP key');
  return data;
}

/** Gives an object fields of its own, whatever it inherits. */
function define(target: object, fields: Record<string, unknown>): object {
  for (const [name, value] of Object.entries(fields)) Object.defineProperty(target, name, { value, writable: true, enumerable: true, configurable: true });
  return target;
}

const jwkFailure = (text = 'Failed to export JWK'): Error => cryptoFailure('CRYPTO_OPERATION_FAILED', text);

function exportJwk({ type, secret, key }: KeyData, target: object, takesPss: boolean): object {
  if (secret) return define(target, { kty: 'oct', k: toBase64(secret) });
  const { kind } = key!;
  const isPrivate = type === kKeyTypePrivate;
  if (kind === 'rsa' || (takesPss && kind === 'rsa-pss')) return exportRsa(key!, target, isPrivate);
  if (kind === 'ec') return exportEc(key!, target, isPrivate);
  if (kind === undefined || !Object.hasOwn(RAW_KINDS, kind)) throw cryptoFailure('CRYPTO_JWK_UNSUPPORTED_KEY_TYPE');
  const raw = (which: number) => {
    const bytes = takeBytes(call('key_raw', key!.address, which));
    if (!bytes) throw jwkFailure();
    return toBase64(bytes);
  };
  return define(target, { kty: 'OKP', crv: RAW_KINDS[kind], x: raw(0), ...(isPrivate && { d: raw(1) }) });
}

const numberOf = (key: Key, name: string, size = 0): Uint8Array<ArrayBuffer> | undefined => takeBytes(call('key_number', key.address, name, size));

function exportRsa(key: Key, target: object, isPrivate: boolean): object {
  const numbers = RSA_NUMBERS.slice(0, isPrivate ? undefined : 2).map(([name, param]) => {
    const number = numberOf(key, param);
    if (!number) throw jwkFailure(isPrivate ? 'Failed to export RSA private key' : undefined);
    return [name, toBase64(number)];
  });
  return define(target, { kty: 'RSA', ...Object.fromEntries(numbers) });
}

function exportEc(key: Key, target: object, isPrivate: boolean): object {
  const curve = call('key_curve', key.address);
  const width = call('curve_width', curve);
  const [x, y, d] = [numberOf(key, 'qx', width), numberOf(key, 'qy', width), isPrivate ? numberOf(key, 'priv', width) : undefined];
  if (!x || !y || (isPrivate && !d)) throw jwkFailure();
  const name = constantText(call('curve_name', curve))!;
  const crv = JWK_CURVES[name];
  if (crv === undefined) throw cryptoFailure('CRYPTO_JWK_UNSUPPORTED_CURVE', `Unsupported JWK EC curve: ${name}.`);
  return define(target, { kty: 'EC', x: toBase64(x), y: toBase64(y), crv, ...(d && { d: toBase64(d) }) });
}

// --- Writing keys ---------------------------------------------------------------------------------------------------------

/** How somebody wants to have a key. Without a format, it stays an object. */
export interface Encoded {
  format?: unknown;
  form?: unknown;
  cipher?: unknown;
  password?: unknown;
}

/** Says whether there is such a cipher before anybody makes a key for it. */
export function checkEncoding({ cipher }: Encoded): void {
  if (typeof cipher === 'string' && !call('cipher_for_key', cipher)) throw cryptoFailure('CRYPTO_UNKNOWN_CIPHER');
}

export function encodeKey(data: KeyData, { format, form, cipher, password }: Encoded): unknown {
  const key = data.key!;
  switch (format) {
    case undefined: return makeHandle(data);
    case kKeyFormatJWK: return exportJwk(data, {}, false);
    case kKeyFormatRawPublic: return key.is('ec') ? exportPoint(key, form as number | undefined) : exportRaw(key, false);
    case kKeyFormatRawPrivate: return key.is('ec') ? exportScalar(key) : exportRaw(key, true);
    case constants.kKeyFormatRawSeed: throw cryptoFailure('CRYPTO_INCOMPATIBLE_KEY_OPTIONS');
  }
  const isPem = format === kKeyFormatPEM;
  const isPrivate = data.type === kKeyTypePrivate;
  const lock = typeof cipher === 'string' ? call('cipher_for_key', cipher) : 0;
  const bytes = takeBytes(isPrivate
    ? call('key_write_private', key.address, Number(isPem), Number(form ?? 0), lock, lock ? bytesOf(password as ArrayBufferView) : NOTHING)
    : call('key_write_public', key.address, Number(isPem), Number(form ?? 0)));
  if (!bytes) throw cryptoError(openssl().run.ERR_peek_error() >>> 0, `Failed to encode ${isPrivate ? 'private' : 'public'} key`);
  return isPem ? asUtf8(bytes) : asBuffer(bytes);
}

function exportRaw(key: Key, isPrivate: boolean): Uint8Array {
  if (!key.is(...Object.keys(RAW_KINDS))) throw cryptoFailure('CRYPTO_INCOMPATIBLE_KEY_OPTIONS');
  return bufferOr(takeBytes(call('key_raw', key.address, Number(isPrivate))), () => jwkFailure(`Failed to get raw ${isPrivate ? 'private' : 'public'} key`));
}

/** The point of a public key, in one of the forms of `point_conversion_form_t`. */
function exportPoint(key: Key, form = UNCOMPRESSED): Uint8Array {
  if (!key.is('ec')) throw cryptoFailure('CRYPTO_INCOMPATIBLE_KEY_OPTIONS');
  const point = takeBytes(call('key_point', key.address)) ?? NOTHING;
  return bufferOr(takeBytes(call('curve_convert', call('key_curve', key.address), point, form)), () => jwkFailure('Failed to export EC public key'));
}

function exportScalar(key: Key): Uint8Array {
  if (!key.is('ec')) throw cryptoFailure('CRYPTO_INCOMPATIBLE_KEY_OPTIONS');
  return bufferOr(numberOf(key, 'priv', call('curve_size', call('key_curve', key.address))), () => jwkFailure('Failed to export EC private key'));
}

// --- What a key says about itself -------------------------------------------------------------------------------------

const bitsOf = (number: Uint8Array | undefined): number => (number?.length ? number.length * 8 - Math.clz32(number[0]!) + 24 : 0);

function detailsOf(key: Key): Record<string, unknown> {
  switch (key.kind) {
    case 'rsa': case 'rsa-pss': {
      const details = { modulusLength: bitsOf(numberOf(key, 'n')), publicExponent: numberOf(key, 'e')!.buffer };
      const limits = key.is('rsa-pss') ? takeParts(call('key_pss', key.address)) : undefined;
      if (!limits) return details;
      const [hash, mask, salt] = limits;
      return { ...details, hashAlgorithm: asLatin1(hash!), mgf1HashAlgorithm: asLatin1(mask!), saltLength: new DataView(salt!.buffer).getInt32(0, true) };
    }
    case 'dsa': return { modulusLength: bitsOf(numberOf(key, 'p')), divisorLength: bitsOf(numberOf(key, 'q')) };
    case 'ec': {
      const name = constantText(call('curve_name', call('key_curve', key.address)));
      return name === undefined || name === 'UNDEF' ? {} : { namedCurve: name };
    }
    case 'dh': return {};
    default: throw cryptoFailure('CRYPTO_INVALID_KEYTYPE');
  }
}

// --- For `lib/` ------------------------------------------------------------------------------------------------------------

export class KeyObjectHandle extends Shared {
  #data!: KeyData;

  static {
    dataOf = (handle) => handle.#data;
    makeHandle = (data) => {
      const handle = new KeyObjectHandle();
      handle.#data = data;
      return handle;
    };
  }

  init(type: number, ...given: unknown[]): number | undefined {
    return alone(() => {
      const [data, format] = given as unknown as KeyArguments;
      if (type === kKeyTypeSecret) {
        const { k } = data as Jwk;
        if (format === kKeyFormatJWK && typeof k !== 'string') throw invalidJwk('Invalid JWK secret key format');
        this.#data = { type, secret: format === kKeyFormatJWK ? fromBase64(k) : bytesOf(data as ArrayBufferView).slice() };
        return undefined;
      }
      const read = (type === kKeyTypePublic ? readPublic : readPrivate)(given as unknown as KeyArguments);
      if (type === kKeyTypePrivate && read.type !== type) {
        if (format === kKeyFormatJWK) throw invalidJwk('JWK does not contain private key material');
        throw cryptoFailure('CRYPTO_INVALID_KEYTYPE');
      }
      this.#data = type === kKeyTypePublic ? { ...read, type } : read;
      return format === kKeyFormatJWK ? this.#data.type : undefined;
    });
  }

  getKeyType(): number { return this.#data.type; }
  getSymmetricKeySize(): number { return this.#data.secret!.length; }
  getAsymmetricKeyType(): string | undefined { return this.#data.key!.kind; }

  checkEcKeyData(): boolean {
    return alone(() => call('key_check', this.#data.key!.address, Number(this.#data.type === kKeyTypePrivate)) !== 0);
  }

  export(format?: unknown, form?: unknown, cipher?: unknown, password?: unknown): unknown {
    if (this.#data.secret) return asBuffer(this.#data.secret.slice());
    checkEncoding({ cipher });
    return alone(() => encodeKey(this.#data, { format, form, cipher, password }));
  }

  exportJwk(target: object, takesPss: boolean): object { return alone(() => exportJwk(this.#data, target, takesPss)); }
  rawPublicKey(): unknown { return alone(() => exportRaw(this.#data.key!, false)); }
  rawPrivateKey(): unknown { return alone(() => exportRaw(this.#data.key!, true)); }
  rawSeed(): never { throw cryptoFailure('CRYPTO_INCOMPATIBLE_KEY_OPTIONS'); }
  exportECPublicRaw(form: number): unknown { return alone(() => exportPoint(this.#data.key!, form)); }
  exportECPrivateRaw(): unknown { return alone(() => exportScalar(this.#data.key!)); }
  exportECPrivatePkcs8(): unknown {
    return alone(() => bufferOr(takeBytes(call('key_write_ec', this.#data.key!.address)), () => jwkFailure('Failed to export EC private key')));
  }

  keyDetail(target: object): object {
    return Object.assign(target, this.#data.secret ? { length: this.#data.secret.length * 8 } : alone(() => detailsOf(this.#data.key!)));
  }

  equals(other: KeyObjectHandle): boolean {
    const { secret, key } = this.#data;
    if (secret) return areSame(secret, other.#data.secret!);
    const result = alone(() => call('EVP_PKEY_eq', key!.address, other.#data.key!.address));
    if (result === -2) throw cryptoFailure('CRYPTO_UNSUPPORTED_OPERATION');
    return result === 1;
  }
}

/** What an object of the public classes keeps for itself. */
const slots = new WeakMap<object, unknown[]>();

function notA(kind: string): never {
  throw codedError(TypeError, 'ERR_INVALID_THIS', `Value of "this" must be of type ${kind}`);
}

type Class = new (...args: unknown[]) => object;
type Extend = (Native: unknown) => Class[];

/** The class of `lib/` for a `CryptoKey` that did not come from the program. */
let OwnCryptoKey: Class | undefined;

export function makeCryptoKey(data: KeyData, algorithm: object, usages: number, isExtractable: boolean): object {
  if (!OwnCryptoKey) environment.requireBuiltin('internal/crypto/keys');
  return new OwnCryptoKey!(makeHandle(data), algorithm, usages, isExtractable);
}

export const keyBinding = {
  KeyObjectHandle,
  isKeyAlgorithmAvailable: (name: string) => KINDS.includes(name.toLowerCase()),
  createNativeKeyObjectClass(extend: Extend) {
    const classes = extend(class NativeKeyObject extends Shared {
      constructor(handle: KeyObjectHandle) {
        // The base class is the first one, and the others are in the order of the types.
        super(() => new classes[1 + handle.getKeyType()]!(handle));
        slots.set(this, [handle.getKeyType(), handle]);
      }
    });
    return classes;
  },
  isKeyObject: (value: object) => slots.get(value)?.length === 2,
  getKeyObjectSlots: (value: object) => slots.get(value)?.slice() ?? notA('KeyObject'),
  createCryptoKeyClass(extend: Extend) {
    const classes = extend(class NativeCryptoKey extends Shared {
      constructor(handle: KeyObjectHandle, algorithm: object, usages: number, isExtractable: boolean, second?: KeyObjectHandle, seed?: Uint8Array) {
        super(() => new OwnCryptoKey!(handle, algorithm, usages, isExtractable, second, seed));
        slots.set(this, [handle.getKeyType(), isExtractable, algorithm, usages, handle, second, seed]);
      }
    });
    OwnCryptoKey = classes[1];
    return classes;
  },
  isCryptoKey: (value: object) => slots.get(value)?.length === 7,
  getCryptoKeySlots: (value: object) => slots.get(value)?.slice() ?? notA('CryptoKey'),
};
