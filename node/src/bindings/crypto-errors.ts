// The errors of Node's C++ for `crypto`, with their classes and their usual texts: src/node_errors.h.

import { codedError } from '../failures.ts';

const ERRORS = {
  CRYPTO_INCOMPATIBLE_KEY_OPTIONS: [Error, 'The selected key encoding is incompatible with the key type'],
  CRYPTO_INVALID_AUTH_TAG: [TypeError, 'Invalid authentication tag'],
  CRYPTO_INVALID_COUNTER: [TypeError, 'Invalid counter'],
  CRYPTO_INVALID_CURVE: [TypeError, 'Invalid EC curve name'],
  CRYPTO_INVALID_DIGEST: [TypeError, 'Invalid digest'],
  CRYPTO_INVALID_IV: [TypeError, 'Invalid initialization vector'],
  CRYPTO_INVALID_JWK: [TypeError, 'Invalid JWK format'],
  CRYPTO_INVALID_KEYLEN: [RangeError, 'Invalid key length'],
  CRYPTO_INVALID_KEYPAIR: [RangeError, 'Invalid key pair'],
  CRYPTO_INVALID_KEYTYPE: [RangeError, 'Invalid key type'],
  CRYPTO_INVALID_MESSAGELEN: [RangeError, 'Invalid message length'],
  CRYPTO_INVALID_SCRYPT_PARAMS: [RangeError, 'Invalid scrypt params'],
  CRYPTO_INVALID_STATE: [Error, 'Invalid state'],
  CRYPTO_INVALID_TAG_LENGTH: [RangeError, 'Invalid taglength'],
  CRYPTO_JWK_UNSUPPORTED_CURVE: [Error, ''],
  CRYPTO_JWK_UNSUPPORTED_KEY_TYPE: [Error, 'Unsupported JWK Key Type.'],
  CRYPTO_OPERATION_FAILED: [Error, 'Operation failed'],
  CRYPTO_TIMING_SAFE_EQUAL_LENGTH: [RangeError, 'Input buffers must have the same byte length'],
  CRYPTO_UNKNOWN_CIPHER: [Error, 'Unknown cipher'],
  CRYPTO_UNKNOWN_DH_GROUP: [Error, 'Unknown DH group'],
  CRYPTO_UNSUPPORTED_OPERATION: [Error, 'Unsupported crypto operation'],
  INVALID_ARG_TYPE: [TypeError, ''],
  INVALID_ARG_VALUE: [TypeError, ''],
  MISSING_ARGS: [TypeError, ''],
  MISSING_PASSPHRASE: [TypeError, ''],
  OSSL_EVP_INVALID_DIGEST: [Error, 'Invalid digest used'],
  OUT_OF_RANGE: [RangeError, ''],
} as const satisfies Record<string, readonly [ErrorConstructor, string]>;

export function cryptoFailure(name: keyof typeof ERRORS, text: string = ERRORS[name][1]): Error {
  return codedError(ERRORS[name][0], `ERR_${name}`, text);
}
