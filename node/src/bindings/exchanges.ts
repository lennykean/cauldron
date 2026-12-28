// How two sides find a common secret: crypto_dh.cc and the ECDH of crypto_ec.cc.

import { description } from '../environment.ts';
import { alone, call, constantText, cryptoError, NOTHING, takeBytes, takeParts } from '../openssl.ts';
import { bytesOf } from '../text.ts';
import { asBuffer } from './buffer.ts';
import { cryptoFailure } from './crypto-errors.ts';
import { BytesJob, bufferOr } from './jobs.ts';
import { areSame, findCurve, Key, readPrivate, readPublic, UNCOMPRESSED, type KeyArguments } from './keys.ts';

// --- With numbers -------------------------------------------------------------------------------------------------------

/** Errors of OpenSSL that Node itself reports: `DH_R_...` in the library `ERR_LIB_DH`. */
const DH_LIBRARY = 5 << 23;
const TOO_SMALL = DH_LIBRARY | 126;
const BAD_GENERATOR = DH_LIBRARY | 101;

/** `DH_CHECK_PUBKEY_...` */
const PUBLIC_TOO_SMALL = 1;
const PUBLIC_TOO_LARGE = 2;
const PUBLIC_INVALID = 4;

const operationFailed = (text: string) => () => cryptoFailure('CRYPTO_OPERATION_FAILED', text);

function withoutZeros(bytes: Uint8Array): Uint8Array {
  const start = bytes.findIndex((byte) => byte !== 0);
  return start < 0 ? NOTHING : bytes.slice(start);
}

export function numberAsBytes(number: number): Uint8Array {
  const bytes = new Uint8Array(4);
  new DataView(bytes.buffer).setUint32(0, number);
  return withoutZeros(bytes);
}

/** Compares two numbers without zeros in front. */
function isLess(one: Uint8Array, other: Uint8Array): boolean {
  if (one.length !== other.length) return one.length < other.length;
  const at = one.findIndex((byte, index) => byte !== other[index]);
  return at >= 0 && one[at]! < other[at]!;
}

/** The bits of a prime from which on Node compares the generator with it. */
const LEAST_COMPARED = 512;
const bitsOf = (number: Uint8Array): number => (number.length ? number.length * 8 + 24 - Math.clz32(number[0]!) : 0);

class DiffieHellman {
  readonly #prime: Uint8Array;
  readonly #generator: Uint8Array;
  #public: Uint8Array | undefined;
  #private: Uint8Array | undefined;

  constructor(prime: number | ArrayBufferView, generator: number | ArrayBufferView) {
    const wrong = () => alone(() => cryptoError(BAD_GENERATOR));
    if (typeof prime === 'number' && prime < 2) throw alone(() => cryptoError(TOO_SMALL));
    if (typeof prime === 'number' && typeof generator !== 'number') throw cryptoFailure('INVALID_ARG_TYPE', 'Second argument must be an int32');
    if (typeof generator === 'number' && generator < 2) throw wrong();
    this.#generator = typeof generator === 'number' ? numberAsBytes(generator) : withoutZeros(bytesOf(generator));
    if (!this.#generator.length || (this.#generator.length === 1 && this.#generator[0]! < 2)) throw wrong();
    const given = typeof prime === 'number' ? undefined : withoutZeros(bytesOf(prime));
    if (given && bitsOf(given) >= LEAST_COMPARED && !isLess(this.#generator, given)) throw wrong();
    this.#prime = alone(() => {
      const shared = given ? call('dh_from_prime', given, this.#generator) : call('dh_from_bits', prime as number, generator as number);
      if (!shared) throw cryptoFailure('INVALID_ARG_VALUE', 'Invalid DH parameters');
      return takeBytes(call('key_number', new Key(shared).address, 'p', 0))!;
    });
  }

  /** What is wrong with the numbers, as bits. */
  get verifyError(): number {
    const found = alone(() => call('dh_check', this.#prime, this.#generator));
    if (found < 0) throw operationFailed('Checking DH parameters failed')();
    return found;
  }

  generateKeys(): Uint8Array {
    const parts = alone(() => takeParts(call('dh_generate', this.#prime, this.#generator, this.#private ?? NOTHING)));
    if (!parts) throw operationFailed('Key generation failed')();
    [this.#private, this.#public] = parts;
    return this.getPublicKey();
  }

  computeSecret(other: ArrayBufferView): Uint8Array {
    return alone(() => {
      const bytes = bytesOf(other);
      const found = call('dh_check_other', this.#prime, this.#generator, bytes);
      if (found < 0) throw cryptoFailure('CRYPTO_INVALID_KEYTYPE', 'Unspecified validation error');
      if (found & PUBLIC_TOO_SMALL) throw cryptoFailure('CRYPTO_INVALID_KEYLEN', 'Supplied key is too small');
      if (found & PUBLIC_TOO_LARGE) throw cryptoFailure('CRYPTO_INVALID_KEYLEN', 'Supplied key is too large');
      if (found & PUBLIC_INVALID) throw cryptoFailure('CRYPTO_INVALID_KEYTYPE', 'Supplied key is invalid');
      return bufferOr(this.#private && takeBytes(call('dh_secret', this.#prime, this.#private, bytes)), operationFailed('Failed to compute shared secret'));
    });
  }

  getPrime(): Uint8Array { return asBuffer(this.#prime.slice()); }
  getGenerator(): Uint8Array { return asBuffer(this.#generator.slice()); }
  getPublicKey(): Uint8Array {
    return bufferOr(this.#public?.slice(), () => cryptoFailure('CRYPTO_INVALID_STATE', 'No public key - did you forget to generate one?'));
  }
  getPrivateKey(): Uint8Array {
    return bufferOr(this.#private?.slice(), () => cryptoFailure('CRYPTO_INVALID_STATE', 'No private key - did you forget to generate one?'));
  }
  setPublicKey(key: ArrayBufferView): void { this.#public = withoutZeros(bytesOf(key)); }
  setPrivateKey(key: ArrayBufferView): void { this.#private = withoutZeros(bytesOf(key)); }
}

/** One with a prime that has a name in the standards. */
class DiffieHellmanGroup extends DiffieHellman {
  constructor(name: string) {
    const prime = takeBytes(call('dh_group', name));
    if (!prime) throw cryptoFailure('CRYPTO_UNKNOWN_DH_GROUP');
    super(prime, 2);
  }
}

/** For two keys of the same kind. */
class DHBitsJob extends BytesJob {
  readonly #own: Key;
  readonly #other: Key;

  constructor(mode: number, ...given: unknown[]) {
    super('DERIVEBITSREQUEST', mode);
    [this.#other, this.#own] = alone(() => [
      readPublic(given.slice(0, 5) as unknown as KeyArguments).key!, readPrivate(given.slice(5, 10) as unknown as KeyArguments).key!,
    ]);
  }

  protected compute(): Uint8Array<ArrayBuffer> | undefined {
    return takeBytes(call('derive', this.#own.address, this.#other.address));
  }
  protected override work(): unknown {
    if (!this.isSync) return super.work();
    // Whoever waits gets an error with a code.
    return alone(() => {
      const bytes = this.compute();
      if (bytes) return bytes.buffer;
      const error = call('ERR_get_error') >>> 0;
      throw error ? cryptoError(error) : new Error(this.failure);
    });
  }
}

// --- With curves --------------------------------------------------------------------------------------------------------

/** Here, a curve has only the name that OpenSSL has for it. */
function curveNamed(name: string): number {
  const curve = findCurve(name);
  if (constantText(call('curve_name', curve)) !== name) throw cryptoFailure('CRYPTO_INVALID_CURVE');
  return curve;
}

const convert = (curve: number, point: Uint8Array, form: number): Uint8Array | undefined => takeBytes(call('curve_convert', curve, point, form));

class ECDH {
  readonly #curve: number;
  /** Without a form that saves bytes. */
  #public: Uint8Array | undefined;
  #private: Uint8Array | undefined;

  constructor(name: string) {
    this.#curve = curveNamed(name);
    if (!call('curve_exists', this.#curve)) throw operationFailed('Failed to create key using named curve')();
  }

  generateKeys(): void {
    alone(() => {
      const address = call('key_generate_ec', this.#curve, 0);
      if (!address) throw operationFailed('Failed to generate key')();
      const key = new Key(address);
      this.#private = takeBytes(call('key_number', key.address, 'priv', 0));
      this.#public = convert(this.#curve, takeBytes(call('key_point', key.address))!, UNCOMPRESSED);
    });
  }

  /** The own keys have to belong together, if both are there. */
  #isPair(): boolean {
    if (!this.#private || !this.#public) return true;
    const expected = takeBytes(call('curve_public', this.#curve, this.#private, UNCOMPRESSED));
    return expected !== undefined && areSame(expected, this.#public);
  }

  computeSecret(other: ArrayBufferView): unknown {
    return alone(() => {
      if (!this.#isPair()) throw cryptoFailure('CRYPTO_INVALID_KEYPAIR');
      const point = convert(this.#curve, bytesOf(other), UNCOMPRESSED);
      // `lib/` makes an error with this code.
      if (!point) return 'ERR_CRYPTO_ECDH_INVALID_PUBLIC_KEY';
      if (!this.#private || !this.#public) throw operationFailed('Failed to compute ECDH key')();
      const [own, peer] = [call('key_from_ec', this.#curve, this.#public, this.#private), call('key_from_ec', this.#curve, point, NOTHING)].map((key) => key && new Key(key));
      return bufferOr(own && peer ? takeBytes(call('derive', own.address, peer.address)) : undefined, operationFailed('Failed to compute ECDH key'));
    });
  }

  getPublicKey(form: number): Uint8Array {
    if (!this.#public) throw operationFailed('Failed to get ECDH public key')();
    return bufferOr(alone(() => convert(this.#curve, this.#public!, form)), operationFailed('Failed to get public key length'));
  }
  getPrivateKey(): Uint8Array {
    return bufferOr(this.#private?.slice(), operationFailed('Failed to get ECDH private key'));
  }

  setPrivateKey(key: ArrayBufferView): void {
    const secret = withoutZeros(bytesOf(key));
    const point = alone(() => takeBytes(call('curve_public', this.#curve, secret, UNCOMPRESSED)));
    if (!point) throw cryptoFailure('CRYPTO_INVALID_KEYTYPE', 'Private key is not valid for specified curve.');
    [this.#private, this.#public] = [secret, point];
  }
  setPublicKey(key: ArrayBufferView): void {
    this.#public = bufferOr(alone(() => convert(this.#curve, bytesOf(key), UNCOMPRESSED)), operationFailed('Failed to convert Buffer to EC_POINT'));
  }
}

function convertKey(key: ArrayBufferView, name: string, form: number): unknown {
  const point = bytesOf(key);
  if (!point.length) return '';
  const curve = curveNamed(name);
  if (!call('curve_exists', curve)) throw operationFailed('Failed to get EC_GROUP')();
  return bufferOr(alone(() => convert(curve, point, form)), operationFailed('Failed to convert Buffer to EC_POINT'));
}

export const exchangeBinding = {
  DiffieHellman, DiffieHellmanGroup, DHBitsJob, ECDH,
  ECDHConvertKey: convertKey,
  getCurves: () => description.crypto.curves,
};
