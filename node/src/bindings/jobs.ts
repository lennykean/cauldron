// `CryptoJob` of crypto_util.h: work that can be waited for, or not.
//
// Everything is computed right here, when the program asks for it. There are no threads for it as in Node, so a new RSA
// key keeps the program waiting. Only the answer comes later, in the way that the caller has chosen.

import { AsyncWrap } from '../async.ts';
import { description, environment } from '../environment.ts';
import { beginRequest, endRequest, whenReady } from '../loop.ts';
import { alone, jobError } from '../openssl.ts';
import { callBack } from '../requests.ts';
import { asBuffer } from './buffer.ts';

const { kCryptoJobSync, kCryptoJobWebCrypto } = description.bindings.crypto;

export abstract class Job extends AsyncWrap {
  readonly #mode: number;

  constructor(provider: string, mode: number) {
    super(provider);
    this.#mode = mode;
  }

  /** The caller waits for the answer. */
  protected get isSync(): boolean {
    return this.#mode === kCryptoJobSync;
  }

  /** The answer is for WebCrypto, which wants `CryptoKey` instead of `KeyObject`. */
  protected get isWebCrypto(): boolean {
    return this.#mode === kCryptoJobWebCrypto;
  }

  protected abstract work(): unknown;

  run(): unknown {
    let error: unknown;
    let value: unknown;
    try {
      value = this.work();
    } catch (thrown) {
      error = thrown;
    }
    if (this.isSync) return [error, value];
    beginRequest();
    if (this.isWebCrypto) {
      return new Promise((resolve, reject) => whenReady(() => {
        endRequest();
        AsyncWrap.enter(this, () => (error === undefined ? resolveWith(resolve, value) : reject(operationError(error))));
      }));
    }
    whenReady(() => {
      endRequest();
      callBack(this as any, 'ondone', error, value);
    });
    return undefined;
  }
}

/** A promise asks what it gets for a method `then`. Nobody who has added one to all objects may see a key that way. */
function resolveWith(resolve: (value: unknown) => void, value: unknown): void {
  const isObject = typeof value === 'object' && value !== null && !Object.hasOwn(value, 'then');
  if (isObject) Object.defineProperty(value, 'then', { value: undefined, configurable: true });
  resolve(value);
  if (isObject) delete (value as { then?: undefined }).then;
}

const operationError = (cause: unknown): Error =>
  new environment.perContext.DOMException('The operation failed for an operation-specific reason', { name: 'OperationError', cause });

/** The bytes of a result, or an error if there are none. */
export function result(bytes: Uint8Array<ArrayBuffer> | undefined, otherwise: string): ArrayBuffer {
  if (!bytes) throw jobError(otherwise);
  return bytes.buffer;
}

/** A job that asks OpenSSL for bytes. */
export abstract class BytesJob extends Job {
  protected readonly failure: string = 'Deriving bits failed';
  protected work(): unknown {
    return alone(() => result(this.compute(), this.failure));
  }
  protected abstract compute(): Uint8Array<ArrayBuffer> | undefined;
}

/** Bytes of OpenSSL as a buffer, or an error if there are none. */
export function bufferOr(bytes: Uint8Array | undefined, failure: () => Error): Uint8Array {
  if (!bytes) throw failure();
  return asBuffer(bytes);
}
