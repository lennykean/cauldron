// Secrets from other secrets, random bytes and primes: crypto_hkdf.cc, crypto_pbkdf2.cc, crypto_scrypt.cc, crypto_random.cc.

import { alone, call, errorLine, jobError, NOTHING, takeBytes } from '../openssl.ts';
import { fillRandom } from '../natives.ts';
import { bytesOf } from '../text.ts';
import { cryptoFailure } from './crypto-errors.ts';
import { checkDigest } from './hashes.ts';
import { BytesJob, Job } from './jobs.ts';
import { secretOf } from './keys.ts';

type Bytes = Uint8Array<ArrayBuffer>;
type Data = ArrayBufferView | ArrayBuffer;

/** Nobody may change the data while the program waits for the answer. */
const copy = (data: unknown): Uint8Array => secretOf(data).slice();

class HKDFJob extends BytesJob {
  readonly #act: () => Bytes | undefined;

  constructor(mode: number, digest: string, key: unknown, salt: Data, info: Data, size: number) {
    super('DERIVEBITSREQUEST', mode);
    checkDigest(digest);
    const [secret, grain, note] = [copy(key), copy(salt), copy(info)];
    if (size > 255 * call('digest_size', digest)) throw cryptoFailure('CRYPTO_INVALID_KEYLEN');
    // Nobody can ask for nothing.
    this.#act = () => (size ? takeBytes(call('hkdf', digest, secret, grain, note, size)) : undefined);
  }

  protected compute(): Bytes | undefined { return this.#act(); }
}

class PBKDF2Job extends BytesJob {
  readonly #act: () => Bytes | undefined;

  constructor(mode: number, password: unknown, salt: Data, rounds: number, size: number, digest: string) {
    super('PBKDF2REQUEST', mode);
    const [secret, grain] = [copy(password), copy(salt)];
    checkDigest(digest);
    this.#act = () => takeBytes(call('pbkdf2', digest, secret, grain, rounds, size));
  }

  protected compute(): Bytes | undefined { return this.#act(); }
}

class ScryptJob extends BytesJob {
  readonly #act: () => Bytes | undefined;

  constructor(mode: number, password: unknown, salt: Data, n: number, r: number, p: number, most: number, size: number) {
    super('SCRYPTREQUEST', mode);
    const [secret, grain] = [copy(password), copy(salt)];
    alone(() => {
      if (takeBytes(call('scrypt', NOTHING, NOTHING, n, r, p, most, 0))) return;
      const error = call('ERR_peek_last_error') >>> 0;
      throw cryptoFailure('CRYPTO_INVALID_SCRYPT_PARAMS', error ? `Invalid scrypt params: ${errorLine(error)}` : undefined);
    });
    // Without any bytes, there is nothing to compute.
    this.#act = () => (size ? takeBytes(call('scrypt', secret, grain, n, r, p, most, size)) : new Uint8Array(0));
  }

  protected compute(): Bytes | undefined { return this.#act(); }
}

// --- Random -----------------------------------------------------------------------------------------------------------

/** The browser fills no more than this at a time. */
const MOST_RANDOM = 65_536;

export function randomFill(target: Data, offset: number, size: number): void {
  const bytes = bytesOf(target).subarray(offset, offset + size);
  const isShared = bytes.buffer instanceof SharedArrayBuffer;
  for (let at = 0; at < bytes.length; at += MOST_RANDOM) {
    const part = bytes.subarray(at, at + MOST_RANDOM);
    if (isShared) {
      const own = new Uint8Array(part.length);
      fillRandom(own);
      part.set(own);
    } else {
      fillRandom(part as Bytes);
    }
  }
}

class RandomBytesJob extends Job {
  readonly #act: () => void;

  constructor(mode: number, target: Data, offset: number, size: number) {
    super('RANDOMBYTESREQUEST', mode);
    this.#act = () => randomFill(target, offset, size);
  }

  protected work(): undefined {
    this.#act();
    return undefined;
  }
}

class RandomPrimeJob extends BytesJob {
  readonly #act: () => Bytes | undefined;

  constructor(mode: number, bits: number, isSafe: boolean, step?: Data, rest?: Data) {
    super('RANDOMPRIMEREQUEST', mode);
    const wishes = [step ? copy(step) : NOTHING, rest ? copy(rest) : NOTHING];
    const verdict = call('prime_check_wishes', bits, ...wishes);
    if (verdict) throw cryptoFailure('OUT_OF_RANGE', `invalid options.${verdict === -1 ? 'add' : 'rem'}`);
    this.#act = () => takeBytes(call('prime_new', bits, Number(isSafe), ...wishes));
  }

  protected compute(): Bytes | undefined { return this.#act(); }
}

class CheckPrimeJob extends Job {
  readonly #act: () => number;

  constructor(mode: number, candidate: Data, checks: number) {
    super('CHECKPRIMEREQUEST', mode);
    const number = copy(candidate);
    this.#act = () => call('prime_check', number, checks);
  }

  protected work(): boolean {
    return alone(() => {
      const answer = this.#act();
      if (answer < 0) throw jobError('Deriving bits failed');
      return answer === 1;
    });
  }
}

export const derivationBinding = {
  HKDFJob, PBKDF2Job, ScryptJob, RandomBytesJob, RandomPrimeJob, CheckPrimeJob,
  randomFillSync: randomFill,
};
