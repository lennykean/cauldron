// New keys: crypto_keygen.cc, and the parts of crypto_rsa.cc, crypto_ec.cc, crypto_dsa.cc and crypto_dh.cc for them.

import { description } from '../environment.ts';
import { fillRandom } from '../natives.ts';
import { alone, call, jobError, takeBytes } from '../openssl.ts';
import { bytesOf } from '../text.ts';
import { cryptoFailure } from './crypto-errors.ts';
import { numberAsBytes } from './exchanges.ts';
import { checkDigest } from './hashes.ts';
import { Job } from './jobs.ts';
import { checkEncoding, encodeKey, findCurve, Key, makeCryptoKey, makeHandle, type Encoded } from './keys.ts';

const constants = description.bindings.crypto;

/** Without a format, `lib/` gets objects. Otherwise, it gets both keys as text or bytes. */
abstract class KeyPairJob extends Job {
  readonly #given: unknown[];
  readonly #make: () => number;

  /** `given` is what `lib/` wants to have, after the numbers for the key itself. */
  constructor(mode: number, given: unknown[], make: () => number) {
    super('KEYPAIRGENREQUEST', mode);
    this.#given = given;
    this.#make = make;
    if (!this.isWebCrypto) checkEncoding(privateForm(given));
  }

  protected work(): unknown {
    return alone(() => {
      const address = this.#make();
      if (!address) throw jobError('Key generation job failed');
      const key = new Key(address);
      const [open, secret] = [{ type: constants.kKeyTypePublic, key }, { type: constants.kKeyTypePrivate, key }];
      if (this.isWebCrypto) {
        const [algorithm, publicUsages, privateUsages, isExtractable] = this.#given as [object, number, number, boolean];
        return {
          publicKey: makeCryptoKey(open, algorithm, publicUsages, true),
          privateKey: makeCryptoKey(secret, algorithm, privateUsages, isExtractable),
        };
      }
      const [format, form] = this.#given;
      return [encodeKey(open, { format, form }), encodeKey(secret, privateForm(this.#given))];
    });
  }
}

const privateForm = ([, , format, form, cipher, password]: unknown[]): Encoded => ({ format, form, cipher, password });

const rawName = (kind: string): string | undefined => ['Ed25519', 'Ed448', 'X25519', 'X448'].find((name) => name.toLowerCase() === kind.toLowerCase());

class NamedKeyPairGenJob extends KeyPairJob {
  constructor(mode: number, kind: string, ...given: unknown[]) {
    const name = rawName(kind);
    if (name === undefined) throw cryptoFailure('INVALID_ARG_VALUE', `The argument 'type' must be a supported key type. Received '${kind}'`);
    super(mode, given, () => call('key_generate', name));
  }
}

class RsaKeyPairGenJob extends KeyPairJob {
  constructor(mode: number, variant: number, bits: number, exponent: number, ...given: unknown[]) {
    if (variant !== constants.kKeyVariantRSA_PSS) {
      super(mode, given, () => call('key_generate_rsa', 0, bits, exponent, undefined, undefined, -1));
      return;
    }
    const [digest, mask, salt = -1, ...rest] = given as [string | undefined, string | undefined, number | undefined, ...unknown[]];
    if (digest !== undefined) checkDigest(digest);
    if (mask !== undefined) checkDigest(mask, `Invalid MGF1 digest: ${mask}`);
    if (given[2] !== undefined && salt < 0) throw cryptoFailure('OUT_OF_RANGE', 'salt length is out of range');
    super(mode, rest, () => call('key_generate_rsa', 1, bits, exponent, digest, mask, salt));
  }
}

class EcKeyPairGenJob extends KeyPairJob {
  constructor(mode: number, name: string, encoding: number | undefined, ...given: unknown[]) {
    const curve = findCurve(name);
    const raw = rawName(name);
    if (raw === undefined && !call('curve_exists', curve)) throw cryptoFailure('CRYPTO_INVALID_CURVE');
    const isExplicit = (encoding ?? constants.OPENSSL_EC_NAMED_CURVE) === constants.OPENSSL_EC_EXPLICIT_CURVE;
    if (!isExplicit && (encoding ?? constants.OPENSSL_EC_NAMED_CURVE) !== constants.OPENSSL_EC_NAMED_CURVE) throw cryptoFailure('OUT_OF_RANGE', 'Invalid param_encoding specified');
    super(mode, given, () => (raw === undefined ? call('key_generate_ec', curve, Number(isExplicit)) : call('key_generate', raw)));
  }
}

class DsaKeyPairGenJob extends KeyPairJob {
  constructor(mode: number, bits: number, divisor: number, ...given: unknown[]) {
    super(mode, given, () => call('key_generate_dsa', bits, divisor));
  }
}

class DhKeyPairGenJob extends KeyPairJob {
  constructor(mode: number, group: string | number | ArrayBufferView, ...given: unknown[]) {
    if (typeof group === 'string') {
      const prime = takeBytes(call('dh_group', group));
      if (!prime) throw cryptoFailure('CRYPTO_UNKNOWN_DH_GROUP');
      super(mode, given, () => call('key_generate_dh', call('dh_from_prime', prime, numberAsBytes(2))));
      return;
    }
    const [generator, ...rest] = given as [number, ...unknown[]];
    if (typeof group === 'number' && group < 0) throw cryptoFailure('OUT_OF_RANGE', 'Invalid prime size');
    const prime = typeof group === 'number' ? undefined : bytesOf(group).slice();
    super(mode, rest, () => call('key_generate_dh', prime ? call('dh_from_prime', prime, numberAsBytes(generator)) : call('dh_from_bits', group as number, generator)));
  }
}

class SecretKeyGenJob extends Job {
  readonly #bits: number;
  readonly #given: unknown[];

  constructor(mode: number, bits: number, ...given: unknown[]) {
    super('KEYGENREQUEST', mode);
    this.#bits = bits;
    this.#given = given;
  }

  protected work(): unknown {
    const secret = new Uint8Array(this.isWebCrypto ? Math.ceil(this.#bits / 8) : this.#bits >>> 3);
    for (let at = 0; at < secret.length; at += 65_536) fillRandom(secret.subarray(at, at + 65_536));
    const data = { type: constants.kKeyTypeSecret, secret };
    if (!this.isWebCrypto) return makeHandle(data);
    // Bits that nobody has asked for are zero.
    if (this.#bits % 8) secret[secret.length - 1]! &= 0xff << (8 - this.#bits % 8);
    const [algorithm, usages, isExtractable] = this.#given as [object, number, boolean];
    return makeCryptoKey(data, algorithm, usages, isExtractable);
  }
}

export const keyPairBinding = {
  NamedKeyPairGenJob, RsaKeyPairGenJob, EcKeyPairGenJob, DsaKeyPairGenJob, DhKeyPairGenJob, SecretKeyGenJob,
};
