// `internalBinding('crypto')`. What it can do is in the files next to this one, most of it by OpenSSL.

import { description } from '../environment.ts';
import { bytesOf } from '../text.ts';
import { certificateBinding } from './certificates.ts';
import { cipherBinding } from './ciphers.ts';
import { cryptoFailure } from './crypto-errors.ts';
import { derivationBinding } from './derivations.ts';
import { exchangeBinding } from './exchanges.ts';
import { Hash, HashJob, Hmac, HmacJob, oneShotDigest } from './hashes.ts';
import { keyPairBinding } from './key-pairs.ts';
import { areSame, keyBinding } from './keys.ts';
import { makeMissing } from './missing.ts';
import { contextBinding } from './secure_context.ts';
import { signatureBinding } from './signatures.ts';

function timingSafeEqual(a: ArrayBufferView, b: ArrayBufferView): boolean {
  const [one, other] = [bytesOf(a), bytesOf(b)];
  if (one.length !== other.length) throw cryptoFailure('CRYPTO_TIMING_SAFE_EQUAL_LENGTH');
  return areSame(one, other);
}

export const makeCrypto = () => ({
  ...makeMissing('crypto'),
  Hash, Hmac, HashJob, HmacJob, oneShotDigest, timingSafeEqual,
  ...keyBinding,
  ...keyPairBinding,
  ...signatureBinding,
  ...cipherBinding,
  ...exchangeBinding,
  ...derivationBinding,
  ...certificateBinding,
  ...contextBinding,
  /** There is no memory here that the system never writes to a disk. */
  secureBuffer: (size: number) => new Uint8Array(size),
  secureHeapUsed: () => undefined,
  getHashes: () => description.crypto.hashes,
  getCachedAliases: () => Object.create(null) as object,
  /** Without `Mac`, there is nothing to choose from. */
  getMacs: () => [],
  getCachedMacAliases: () => Object.create(null) as object,
  getCiphers: () => description.crypto.ciphers,
  getFipsCrypto: () => 0,
  getFipsCryptoGeneration: () => 0,
  setupFipsIndicatorChannel() {},
  testFipsCrypto: () => false,
  getOpenSSLSecLevelCrypto: () => 2,
});
