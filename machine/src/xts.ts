// AES-XTS, the way in which hard disks are encrypted (IEEE 1619). The browser's own encryption only has functions that
// return a promise, and what the kernel wants from the disk has to be there when the call returns.
//
// What is encrypted is as long as before, and each block of 16 bytes stands for itself. So if the PC loses power, a
// store has as much of the old and of the new as it would have without encryption. The price is that nobody notices if
// somebody has changed a store: this keeps files secret, and nothing else.
import { ecb } from '@noble/ciphers/aes.js';

export const BLOCK = 16;
/** Two keys of 32 bytes. */
export const KEY_LENGTH = 64;
/** What has a number of its own, in bytes. */
const UNIT = 4096;

/** The library allows one use of each. */
const aes = (key: Uint8Array) => ecb(key, { disablePadding: true });

export class Xts {
  readonly #data: Uint8Array;
  readonly #tweak: Uint8Array;
  readonly #store: number;

  /** Two stores with the same key need different numbers. Otherwise, one could see where both have the same. */
  constructor(key: Uint8Array, store = 0) {
    if (key.length !== KEY_LENGTH) throw new Error(`A key has ${KEY_LENGTH} bytes, and not ${key.length}`);
    this.#data = key.slice(0, KEY_LENGTH / 2);
    this.#tweak = key.slice(KEY_LENGTH / 2);
    this.#store = store;
  }

  /** `at` is where the first byte is in the store. Both `at` and the length are multiples of 16. */
  encrypt(bytes: Uint8Array, at: number): Uint8Array {
    return this.#change(bytes, at, (blocks) => aes(this.#data).encrypt(blocks));
  }

  decrypt(bytes: Uint8Array, at: number): Uint8Array {
    return this.#change(bytes, at, (blocks) => aes(this.#data).decrypt(blocks));
  }

  #change(bytes: Uint8Array, at: number, cipher: (blocks: Uint8Array) => Uint8Array): Uint8Array {
    if (bytes.length === 0) return new Uint8Array();
    const tweaks = this.#tweaks(at, bytes.length);
    const result = cipher(xor(bytes, tweaks));
    return xor(result, tweaks);
  }

  /** What makes each block different from others with the same contents. */
  #tweaks(at: number, length: number): Uint8Array {
    const tweaks = new Uint8Array(length);
    const units = Math.floor((at + length - 1) / UNIT) - Math.floor(at / UNIT) + 1;
    const numbers = new Uint8Array(units * BLOCK);
    const view = new DataView(numbers.buffer);
    for (let i = 0; i < units; i++) {
      view.setBigUint64(i * BLOCK, BigInt(Math.floor(at / UNIT) + i), true);
      view.setUint32(i * BLOCK + 8, this.#store, true);
    }
    const first = aes(this.#tweak).encrypt(numbers);
    let done = 0;
    for (let i = 0; i < units; i++) {
      const tweak = first.subarray(i * BLOCK, (i + 1) * BLOCK);
      for (let skipped = i === 0 ? (at % UNIT) / BLOCK : 0; skipped > 0; skipped--) double(tweak);
      const end = Math.min(length, (Math.floor(at / UNIT) + i + 1) * UNIT - at);
      for (; done < end; done += BLOCK) {
        tweaks.set(tweak, done);
        double(tweak);
      }
    }
    return tweaks;
  }
}

/** Times x in GF(2^128), as XTS writes these numbers. */
function double(tweak: Uint8Array): void {
  let carry = 0;
  for (let i = 0; i < BLOCK; i++) {
    const byte = tweak[i]!;
    tweak[i] = (byte << 1) | carry;
    carry = byte >> 7;
  }
  if (carry) tweak[0]! ^= 0x87;
}

function xor(bytes: Uint8Array, others: Uint8Array): Uint8Array {
  const result = new Uint8Array(bytes.length);
  for (let i = 0; i < bytes.length; i++) result[i] = bytes[i]! ^ others[i]!;
  return result;
}
