// Signatures: crypto_sig.cc.

import { description } from '../environment.ts';
import { alone, call, cryptoError, jobError, NOTHING, takeBytes, takeError } from '../openssl.ts';
import { bytesOf, decode, Encoding } from '../text.ts';
import { asBuffer } from './buffer.ts';
import { cryptoFailure } from './crypto-errors.ts';
import { checkDigest, hasDigest, input, makeHasher } from './hashes.ts';
import { Job } from './jobs.ts';
import { readPrivate, readPublic, type Key, type KeyArguments } from './keys.ts';

const constants = description.bindings.crypto;

/** For a number that nobody has chosen, see crypto.c. */
const NONE = -0x8000_0000;

/** How to fill up a hash for RSA, and how to write the two numbers of the other signatures. */
interface Options {
  padding: number;
  salt: number;
  isPlain: boolean;
}

function optionsOf(padding: unknown, salt: unknown, encoding: unknown): Options {
  const isPlain = encoding === constants.kSigEncP1363;
  if (encoding !== undefined && !isPlain && encoding !== constants.kSigEncDER) throw cryptoFailure('OUT_OF_RANGE', 'invalid signature encoding');
  return { padding: typeof padding === 'number' ? padding : NONE, salt: typeof salt === 'number' ? salt : NONE, isPlain };
}

// Keys that hash the data in a way of their own, so that nobody can give them a hash.
const isOneShot = (key: Key): boolean => key.is('ed25519', 'ed448');

/** Two numbers side by side, instead of the form of OpenSSL. */
function split(key: Key, signature: Uint8Array<ArrayBuffer>): Uint8Array<ArrayBuffer> {
  const half = call('sign_half', key.address);
  return half ? takeBytes(call('sign_split', signature, half)) ?? signature : signature;
}

/** And back. Nothing if they do not have the size that they have for this key. */
function join(key: Key, signature: Uint8Array): Uint8Array | undefined {
  const half = call('sign_half', key.address);
  if (!half) return signature;
  return signature.length === 2 * half ? takeBytes(call('sign_join', signature)) : undefined;
}

function signHash(key: Key, digest: string, hash: Uint8Array, { padding, salt }: Options): Uint8Array<ArrayBuffer> | undefined {
  return takeBytes(call('sign_hash', key.address, digest, hash, padding, salt));
}
function verifyHash(key: Key, digest: string, hash: Uint8Array, signature: Uint8Array, { padding, salt }: Options): boolean {
  return call('verify_hash', key.address, digest, hash, signature, padding, salt) === 1;
}

const hashOf = (digest: string, data: Uint8Array): Uint8Array => {
  const hasher = makeHasher(digest);
  hasher.update(data);
  return hasher.digest();
};

// --- In pieces --------------------------------------------------------------------------------------------------------

/** What `Sign` and `Verify` do in the same way: they collect the hash. */
class Collector {
  #digest = '';
  #hasher: ReturnType<typeof makeHasher> | undefined;

  init(digest: string): void {
    if (!hasDigest(digest)) throw cryptoFailure('CRYPTO_INVALID_DIGEST');
    this.#digest = digest;
    this.#hasher = makeHasher(digest);
  }

  update(data: unknown, encoding?: unknown): void {
    if (!this.#hasher) throw cryptoFailure('CRYPTO_INVALID_STATE', 'Not initialised');
    this.#hasher.update(input(data, encoding));
  }

  /** The end. Afterwards, nothing more can come. */
  protected end(): { digest: string; hash: Uint8Array } {
    if (!this.#hasher) throw cryptoFailure('CRYPTO_INVALID_STATE', 'Not initialised');
    const hash = this.#hasher.digest();
    this.#hasher = undefined;
    return { digest: this.#digest, hash };
  }
}

const refuseOneShot = (key: Key): void => {
  if (isOneShot(key)) throw cryptoFailure('CRYPTO_UNSUPPORTED_OPERATION');
};

/** What OpenSSL says, or what Node says if it says nothing. */
function failure(text: string): Error {
  const error = takeError();
  return error ? cryptoError(error) : cryptoFailure('CRYPTO_OPERATION_FAILED', text);
}

class Sign extends Collector {
  sign(...given: unknown[]): Uint8Array {
    return alone(() => {
      const key = readPrivate(given as unknown as KeyArguments).key!;
      refuseOneShot(key);
      const options = optionsOf(given[5], given[6], given[7]);
      const { digest, hash } = this.end();
      const signature = signHash(key, digest, hash, options);
      if (!signature) throw failure('PEM_read_bio_PrivateKey failed');
      return asBuffer(options.isPlain ? split(key, signature) : signature);
    });
  }
}

class Verify extends Collector {
  verify(...given: unknown[]): boolean {
    return alone(() => {
      const key = readPublic(given as unknown as KeyArguments).key!;
      refuseOneShot(key);
      const options = optionsOf(given[6], given[7], given[8]);
      const bytes = bytesOf(given[5] as ArrayBufferView);
      const signature = options.isPlain ? join(key, bytes) : bytes;
      if (!signature) throw cryptoFailure('CRYPTO_OPERATION_FAILED', 'Malformed signature');
      const { digest, hash } = this.end();
      return verifyHash(key, digest, hash, signature, options);
    });
  }
}

// --- At once ------------------------------------------------------------------------------------------------------------

class SignJob extends Job {
  readonly #act: () => unknown;

  constructor(mode: number, way: number, ...given: unknown[]) {
    super('SIGNREQUEST', mode);
    const [data, digest, salt, padding, encoding, extra, signature] = given.slice(5);
    this.#act = alone(() => {
      const isSigning = way === constants.kSignJobModeSign;
      const task: Task = {
        key: (isSigning ? readPrivate : readPublic)(given as unknown as KeyArguments).key!,
        data: bytesOf(data as ArrayBufferView).slice(),
        digest: typeof digest === 'string' ? checkDigest(digest) : undefined,
        extra: extra === undefined ? NOTHING : bytesOf(extra as ArrayBufferView).slice(),
        ...optionsOf(padding, salt, encoding),
      };
      if (task.extra.length > 255) throw cryptoFailure('OUT_OF_RANGE', 'context string must be at most 255 bytes');
      if (isSigning) return () => this.#sign(task);
      const bytes = bytesOf(signature as ArrayBufferView).slice();
      // A signature that has not the right size is one that is not right.
      const whole = task.isPlain ? join(task.key, bytes) ?? NOTHING : bytes;
      return () => this.#verify(task, whole);
    });
  }

  protected work(): unknown {
    return alone(this.#act);
  }

  #sign(task: Task): ArrayBuffer {
    const { key, digest, data, extra, padding, salt, isPlain } = task;
    this.#checkExtra(task);
    let signature = takeBytes(call('sign', key.address, digest, data, padding, salt, extra));
    const step = call('sign_step');
    if (!signature && step === READY && canHashFirst(task)) signature = signHash(key, digest!, hashOf(digest!, data), task);
    if (!signature) throw this.#failure(step ? 'PEM_read_bio_PrivateKey failed' : 'EVP_SignInit_ex failed');
    return (isPlain ? split(key, signature) : signature).buffer;
  }

  #verify(task: Task, signature: Uint8Array): boolean {
    const { key, digest, data, extra, padding, salt } = task;
    this.#checkExtra(task);
    const verdict = call('verify', key.address, digest, data, signature, padding, salt, extra);
    if (verdict === NONE) throw this.#failure(call('sign_step') ? 'PEM_read_bio_PrivateKey failed' : 'EVP_SignInit_ex failed');
    if (verdict === 1) return !hasWeakPoint(key, signature);
    return verdict < 0 && canHashFirst(task) && verifyHash(key, digest!, hashOf(digest!, data), signature, task);
  }

  #checkExtra({ key, extra }: Task): void {
    if (extra.length && !(isOneShot(key) && call('sign_takes_context', key.address))) throw this.#failure('Context parameter is unsupported');
  }

  /** Whoever waits for the answer gets an error with a code. */
  #failure(text: string): Error {
    return this.isSync ? failure(text) : jobError('Deriving bits failed');
  }
}

/** What `sign_step` returns if OpenSSL has taken the key and all options. */
const READY = 2;

interface Task extends Options {
  key: Key;
  data: Uint8Array;
  digest: string | undefined;
  /** What the signature is for, with keys that know this. */
  extra: Uint8Array;
}

/** Some old hash functions work only if OpenSSL gets the hash, and not the data. */
const canHashFirst = ({ key, digest, extra }: Task): boolean =>
  digest !== undefined && !extra.length && key.is('rsa', 'rsa-pss', 'ec', 'dsa');

/**
 * Points for which a signature says nothing, because it fits to nearly every text. Node refuses them, and so do
 * browsers. The lists are those of ncrypto.cc: all points of a small order, also in ways of writing that nobody should use.
 */
const WEAK_25519 = [
  '01' + '00'.repeat(31), 'ec' + 'ff'.repeat(30) + '7f', '00'.repeat(31) + '80', '00'.repeat(32),
  'c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a', 'c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac03fa',
  '26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc05', '26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc85',
  '01' + '00'.repeat(30) + '80', 'ec' + 'ff'.repeat(31), 'ee' + 'ff'.repeat(30) + '7f', 'ee' + 'ff'.repeat(31), 'ed' + 'ff'.repeat(31), 'ed' + 'ff'.repeat(30) + '7f',
];
const WEAK_448 = ['01' + '00'.repeat(56), 'fe' + 'ff'.repeat(27) + 'fe' + 'ff'.repeat(27) + '00', '00'.repeat(57), '00'.repeat(56) + '80'];

function hasWeakPoint(key: Key, signature: Uint8Array): boolean {
  const weak = key.is('ed25519') ? WEAK_25519 : key.is('ed448') ? WEAK_448 : [];
  if (!weak.length) return false;
  const size = weak[0]!.length / 2;
  const points = [signature.subarray(0, size), takeBytes(call('key_raw', key.address, 0)) ?? NOTHING].map((point) => decode(point, 0, point.length, Encoding.Hex));
  return points.some((point) => weak.includes(point));
}

export const signatureBinding = { Sign, Verify, SignJob };
