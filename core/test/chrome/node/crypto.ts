// The part of `node:crypto` that the client tests use, and `Buffer`, for a browser.

/** Only what the tests need from Node's class with this name. */
export class Buffer extends Uint8Array<ArrayBuffer> {
  static override from(data: any): Buffer {
    const bytes: Uint8Array = typeof data === 'string' ? new TextEncoder().encode(data) : data;
    const buffer = new Buffer(new ArrayBuffer(bytes.length));
    buffer.set(bytes);
    return buffer;
  }

  static concat(parts: Uint8Array[]): Buffer {
    const buffer = new Buffer(new ArrayBuffer(parts.reduce((sum, part) => sum + part.length, 0)));
    let at = 0;
    for (const part of parts) {
      buffer.set(part, at);
      at += part.length;
    }
    return buffer;
  }

  override toString(encoding?: string): string {
    return encoding === 'hex' ? Array.from(this, (byte) => byte.toString(16).padStart(2, '0')).join('') : new TextDecoder().decode(this);
  }
}

export function randomBytes(size: number): Buffer {
  const bytes = new Buffer(new ArrayBuffer(size));
  // The browser only gives 64 KB at a time.
  for (let at = 0; at < size; at += 65536) crypto.getRandomValues(bytes.subarray(at, at + 65536));
  return bytes;
}

export function createHash(name: string): { update(data: Uint8Array): { digest(encoding: 'hex'): string } } {
  if (name !== 'md5') throw new Error(`There is no ${name}`);
  return { update: (data) => ({ digest: () => md5(data) }) };
}

/** From RFC 1321. Browsers do not offer it, because it is not safe for passwords and signatures. */
function md5(data: Uint8Array): string {
  const shifts = [[7, 12, 17, 22], [5, 9, 14, 20], [4, 11, 16, 23], [6, 10, 15, 21]];
  const constants = Array.from({ length: 64 }, (_, i) => Math.floor(Math.abs(Math.sin(i + 1)) * 2 ** 32));
  const padded = new Uint8Array(Math.ceil((data.length + 9) / 64) * 64);
  padded.set(data);
  padded[data.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setBigUint64(padded.length - 8, BigInt(data.length) * 8n, true);

  let [a, b, c, d] = [0x67452301, 0xefcdab89 | 0, 0x98badcfe | 0, 0x10325476];
  for (let block = 0; block < padded.length; block += 64) {
    const before = [a, b, c, d] as const;
    for (let i = 0; i < 64; i++) {
      const round = i >> 4;
      const mixed = [(b & c) | (~b & d), (d & b) | (~d & c), b ^ c ^ d, c ^ (b | ~d)][round]!;
      const word = [i, (5 * i + 1) % 16, (3 * i + 5) % 16, (7 * i) % 16][round]!;
      const sum = (a + mixed + constants[i]! + view.getInt32(block + word * 4, true)) | 0;
      const shift = shifts[round]![i % 4]!;
      [a, d, c, b] = [d, c, b, (b + ((sum << shift) | (sum >>> (32 - shift)))) | 0];
    }
    [a, b, c, d] = [(a + before[0]) | 0, (b + before[1]) | 0, (c + before[2]) | 0, (d + before[3]) | 0];
  }
  const digest = new DataView(new ArrayBuffer(16));
  [a, b, c, d].forEach((word, at) => digest.setInt32(at * 4, word, true));
  return Buffer.from(new Uint8Array(digest.buffer)).toString('hex');
}
