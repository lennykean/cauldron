// The common hash functions. They are here as long as there is no OpenSSL that could do this.

/** Takes bytes and says at the end what their digest is. */
export abstract class Digest {
  abstract readonly size: number;
  readonly blockSize: number;
  #block: Uint8Array;
  #view: DataView;
  #used = 0;
  #length = 0;
  readonly #isLittle: boolean;

  constructor(blockSize: number, isLittle: boolean) {
    this.blockSize = blockSize;
    this.#block = new Uint8Array(blockSize);
    this.#view = new DataView(this.#block.buffer);
    this.#isLittle = isLittle;
  }

  /** Works in whole blocks. */
  protected abstract compress(view: DataView, at: number, end: number): void;
  protected abstract result(): Uint8Array;
  protected abstract fresh(): Digest;
  protected abstract copyState(from: this): void;

  update(bytes: Uint8Array): void {
    const { blockSize } = this;
    this.#length += bytes.length;
    let at = 0;
    if (this.#used) {
      at = Math.min(blockSize - this.#used, bytes.length);
      this.#block.set(bytes.subarray(0, at), this.#used);
      this.#used += at;
      if (this.#used < blockSize) return;
      this.compress(this.#view, 0, blockSize);
      this.#used = 0;
    }
    const end = at + Math.floor((bytes.length - at) / blockSize) * blockSize;
    if (end > at) this.compress(new DataView(bytes.buffer, bytes.byteOffset, bytes.length), at, end);
    if (end < bytes.length) {
      this.#block.set(bytes.subarray(end));
      this.#used = bytes.length - end;
    }
  }

  digest(): Uint8Array {
    const { blockSize } = this;
    const block = this.#block;
    const bits = this.#length * 8;
    block[this.#used++] = 0x80;
    block.fill(0, this.#used);
    if (this.#used > blockSize - blockSize / 8) {
      this.compress(this.#view, 0, blockSize);
      block.fill(0);
    }
    const [high, low] = [Math.floor(bits / 2 ** 32), bits >>> 0];
    this.#view.setUint32(blockSize - 8, this.#isLittle ? low : high, this.#isLittle);
    this.#view.setUint32(blockSize - 4, this.#isLittle ? high : low, this.#isLittle);
    this.compress(this.#view, 0, blockSize);
    return this.result().subarray(0, this.size);
  }

  copy(): Digest {
    const copy = this.fresh();
    copy.#block.set(this.#block);
    copy.#used = this.#used;
    copy.#length = this.#length;
    copy.copyState(this);
    return copy;
  }
}

/** The bits after the comma of roots of the first primes, where the constants come from. */
function rootsOfPrimes(count: number, root: (value: number) => number): number[] {
  const roots: number[] = [];
  for (let number = 2; roots.length < count; number++) {
    let isPrime = true;
    for (let other = 2; other * other <= number; other++) if (number % other === 0) isPrime = false;
    if (isPrime) roots.push(Math.floor((root(number) % 1) * 2 ** 32) | 0);
  }
  return roots;
}

const K256 = new Int32Array(rootsOfPrimes(64, Math.cbrt));
const W = new Int32Array(80);

class Sha256 extends Digest {
  readonly size: number;
  readonly #start: number[];
  #state: Int32Array;

  constructor(size: number, start: number[]) {
    super(64, false);
    this.size = size;
    this.#start = start;
    this.#state = new Int32Array(start);
  }

  protected compress(view: DataView, from: number, end: number): void {
    const state = this.#state;
    let a = state[0]!, b = state[1]!, c = state[2]!, d = state[3]!, e = state[4]!, f = state[5]!, g = state[6]!, h = state[7]!;
    for (let at = from; at < end; at += 64) {
      for (let index = 0; index < 16; index++) W[index] = view.getInt32(at + 4 * index);
      for (let index = 16; index < 64; index++) {
        const x = W[index - 15]!;
        const y = W[index - 2]!;
        const s = ((x >>> 7) | (x << 25)) ^ ((x >>> 18) | (x << 14)) ^ (x >>> 3);
        const t = ((y >>> 17) | (y << 15)) ^ ((y >>> 19) | (y << 13)) ^ (y >>> 10);
        W[index] = (W[index - 16]! + s + W[index - 7]! + t) | 0;
      }
      for (let index = 0; index < 64; index++) {
        const s = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
        const first = (h + s + ((e & f) ^ (~e & g)) + K256[index]! + W[index]!) | 0;
        const t = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
        const second = (t + ((a & b) ^ (a & c) ^ (b & c))) | 0;
        h = g;
        g = f;
        f = e;
        e = (d + first) | 0;
        d = c;
        c = b;
        b = a;
        a = (first + second) | 0;
      }
      a = state[0] = (state[0]! + a) | 0;
      b = state[1] = (state[1]! + b) | 0;
      c = state[2] = (state[2]! + c) | 0;
      d = state[3] = (state[3]! + d) | 0;
      e = state[4] = (state[4]! + e) | 0;
      f = state[5] = (state[5]! + f) | 0;
      g = state[6] = (state[6]! + g) | 0;
      h = state[7] = (state[7]! + h) | 0;
    }
  }

  protected result(): Uint8Array { return bigEndian(this.#state); }
  protected fresh(): Digest { return new Sha256(this.size, this.#start); }
  protected copyState(from: this): void { this.#state = from.#state.slice(); }
}

function bigEndian(state: Int32Array): Uint8Array {
  const view = new DataView(new ArrayBuffer(4 * state.length));
  state.forEach((word, index) => view.setInt32(4 * index, word));
  return new Uint8Array(view.buffer);
}

const SHA1_START = [0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476, 0xc3d2e1f0];

class Sha1 extends Digest {
  readonly size = 20;
  #state = new Int32Array(SHA1_START);

  constructor() {
    super(64, false);
  }

  protected compress(view: DataView, from: number, end: number): void {
    const state = this.#state;
    let a = state[0]!, b = state[1]!, c = state[2]!, d = state[3]!, e = state[4]!;
    for (let at = from; at < end; at += 64) {
      for (let index = 0; index < 16; index++) W[index] = view.getInt32(at + 4 * index);
      for (let index = 16; index < 80; index++) {
        const word = W[index - 3]! ^ W[index - 8]! ^ W[index - 14]! ^ W[index - 16]!;
        W[index] = (word << 1) | (word >>> 31);
      }
      for (let index = 0; index < 80; index++) {
        const mix = index < 20 ? ((b & c) | (~b & d)) + 0x5a827999
          : index < 40 ? (b ^ c ^ d) + 0x6ed9eba1
            : index < 60 ? ((b & c) | (b & d) | (c & d)) + 0x8f1bbcdc
              : (b ^ c ^ d) + 0xca62c1d6;
        const next = (((a << 5) | (a >>> 27)) + mix + e + W[index]!) | 0;
        e = d;
        d = c;
        c = (b << 30) | (b >>> 2);
        b = a;
        a = next;
      }
      a = state[0] = (state[0]! + a) | 0;
      b = state[1] = (state[1]! + b) | 0;
      c = state[2] = (state[2]! + c) | 0;
      d = state[3] = (state[3]! + d) | 0;
      e = state[4] = (state[4]! + e) | 0;
    }
  }

  protected result(): Uint8Array { return bigEndian(this.#state); }
  protected fresh(): Digest { return new Sha1(); }
  protected copyState(from: this): void { this.#state = from.#state.slice(); }
}

const MD5_K = new Int32Array(Array.from({ length: 64 }, (_, index) => Math.floor(Math.abs(Math.sin(index + 1)) * 2 ** 32) | 0));
const MD5_S = [7, 12, 17, 22, 5, 9, 14, 20, 4, 11, 16, 23, 6, 10, 15, 21];

class Md5 extends Digest {
  readonly size = 16;
  #state = new Int32Array(SHA1_START.slice(0, 4));

  constructor() {
    super(64, true);
  }

  protected compress(view: DataView, from: number, end: number): void {
    const state = this.#state;
    let a = state[0]!, b = state[1]!, c = state[2]!, d = state[3]!;
    for (let at = from; at < end; at += 64) {
      for (let index = 0; index < 16; index++) W[index] = view.getInt32(at + 4 * index, true);
      for (let index = 0; index < 64; index++) {
        const round = index >> 4;
        const mix = round === 0 ? (b & c) | (~b & d) : round === 1 ? (d & b) | (~d & c) : round === 2 ? b ^ c ^ d : c ^ (b | ~d);
        const word = round === 0 ? index : round === 1 ? (5 * index + 1) & 15 : round === 2 ? (3 * index + 5) & 15 : (7 * index) & 15;
        const sum = (a + mix + MD5_K[index]! + W[word]!) | 0;
        const by = MD5_S[4 * round + (index & 3)]!;
        a = d;
        d = c;
        c = b;
        b = (b + ((sum << by) | (sum >>> (32 - by)))) | 0;
      }
      a = state[0] = (state[0]! + a) | 0;
      b = state[1] = (state[1]! + b) | 0;
      c = state[2] = (state[2]! + c) | 0;
      d = state[3] = (state[3]! + d) | 0;
    }
  }

  protected result(): Uint8Array { return new Uint8Array(this.#state.slice().buffer); }
  protected fresh(): Digest { return new Md5(); }
  protected copyState(from: this): void { this.#state = from.#state.slice(); }
}

/** The first 64 bits after the comma of the cube roots of primes, as pairs of words. */
const K512 = (() => {
  const words = new Int32Array(160);
  let count = 0;
  for (let number = 2n; count < 80; number++) {
    let isPrime = true;
    for (let other = 2n; other * other <= number; other++) if (number % other === 0n) isPrime = false;
    if (!isPrime) continue;
    // The cube root of `number` times 2^64, by Newton's method.
    const target = number << 192n;
    let root = 1n << 67n;
    for (;;) {
      const next = (2n * root + target / (root * root)) / 3n;
      if (next >= root) break;
      root = next;
    }
    words[2 * count] = Number((root >> 32n) & 0xffff_ffffn) | 0;
    words[2 * count + 1] = Number(root & 0xffff_ffffn) | 0;
    count++;
  }
  return words;
})();
const W512 = new Int32Array(160);

class Sha512 extends Digest {
  readonly size: number;
  readonly #start: number[];
  #state: Int32Array;

  constructor(size: number, start: number[]) {
    super(128, false);
    this.size = size;
    this.#start = start;
    this.#state = new Int32Array(start);
  }

  protected compress(view: DataView, from: number, end: number): void {
    const S = this.#state;
    const w = W512;
    for (let at = from; at < end; at += 128) {
      for (let index = 0; index < 32; index++) w[index] = view.getInt32(at + 4 * index);
      for (let index = 32; index < 160; index += 2) {
        const xh = w[index - 30]!, xl = w[index - 29]!, yh = w[index - 4]!, yl = w[index - 3]!;
        const sh = ((xh >>> 1) | (xl << 31)) ^ ((xh >>> 8) | (xl << 24)) ^ (xh >>> 7);
        const sl = ((xl >>> 1) | (xh << 31)) ^ ((xl >>> 8) | (xh << 24)) ^ ((xl >>> 7) | (xh << 25));
        const th = ((yh >>> 19) | (yl << 13)) ^ ((yl >>> 29) | (yh << 3)) ^ (yh >>> 6);
        const tl = ((yl >>> 19) | (yh << 13)) ^ ((yh >>> 29) | (yl << 3)) ^ ((yl >>> 6) | (yh << 26));
        const low = (w[index - 31]! >>> 0) + (sl >>> 0) + (w[index - 13]! >>> 0) + (tl >>> 0);
        w[index + 1] = low | 0;
        w[index] = (w[index - 32]! + sh + w[index - 14]! + th + Math.floor(low / 2 ** 32)) | 0;
      }
      let ah = S[0]!, al = S[1]!, bh = S[2]!, bl = S[3]!, ch = S[4]!, cl = S[5]!, dh = S[6]!, dl = S[7]!;
      let eh = S[8]!, el = S[9]!, fh = S[10]!, fl = S[11]!, gh = S[12]!, gl = S[13]!, hh = S[14]!, hl = S[15]!;
      for (let index = 0; index < 160; index += 2) {
        const sh = ((eh >>> 14) | (el << 18)) ^ ((eh >>> 18) | (el << 14)) ^ ((el >>> 9) | (eh << 23));
        const sl = ((el >>> 14) | (eh << 18)) ^ ((el >>> 18) | (eh << 14)) ^ ((eh >>> 9) | (el << 23));
        const low = (hl >>> 0) + (sl >>> 0) + (((el & fl) ^ (~el & gl)) >>> 0) + (K512[index + 1]! >>> 0) + (w[index + 1]! >>> 0);
        const high = (hh + sh + ((eh & fh) ^ (~eh & gh)) + K512[index]! + w[index]! + Math.floor(low / 2 ** 32)) | 0;
        const th = ((ah >>> 28) | (al << 4)) ^ ((al >>> 2) | (ah << 30)) ^ ((al >>> 7) | (ah << 25));
        const tl = ((al >>> 28) | (ah << 4)) ^ ((ah >>> 2) | (al << 30)) ^ ((ah >>> 7) | (al << 25));
        const low2 = (tl >>> 0) + (((al & bl) ^ (al & cl) ^ (bl & cl)) >>> 0);
        const high2 = (th + ((ah & bh) ^ (ah & ch) ^ (bh & ch)) + Math.floor(low2 / 2 ** 32)) | 0;
        hh = gh; hl = gl; gh = fh; gl = fl; fh = eh; fl = el;
        const sumE = (dl >>> 0) + (low >>> 0);
        el = sumE | 0;
        eh = (dh + high + (sumE >= 2 ** 32 ? 1 : 0)) | 0;
        dh = ch; dl = cl; ch = bh; cl = bl; bh = ah; bl = al;
        const sumA = (low >>> 0) + (low2 >>> 0);
        al = sumA | 0;
        ah = (high + high2 + (sumA >= 2 ** 32 ? 1 : 0)) | 0;
      }
      const add = (index: number, high: number, low: number): void => {
        const sum = (S[index + 1]! >>> 0) + (low >>> 0);
        S[index + 1] = sum | 0;
        S[index] = (S[index]! + high + (sum >= 2 ** 32 ? 1 : 0)) | 0;
      };
      add(0, ah, al);
      add(2, bh, bl);
      add(4, ch, cl);
      add(6, dh, dl);
      add(8, eh, el);
      add(10, fh, fl);
      add(12, gh, gl);
      add(14, hh, hl);
    }
  }

  protected result(): Uint8Array { return bigEndian(this.#state); }
  protected fresh(): Digest { return new Sha512(this.size, this.#start); }
  protected copyState(from: this): void { this.#state = from.#state.slice(); }
}

const SHA256_START = rootsOfPrimes(8, Math.sqrt);
const SHA224_START = [0xc1059ed8, 0x367cd507, 0x3070dd17, 0xf70e5939, 0xffc00b31, 0x68581511, 0x64f98fa7, 0xbefa4fa4];
const SHA512_START = [
  0x6a09e667, 0xf3bcc908, 0xbb67ae85, 0x84caa73b, 0x3c6ef372, 0xfe94f82b, 0xa54ff53a, 0x5f1d36f1,
  0x510e527f, 0xade682d1, 0x9b05688c, 0x2b3e6c1f, 0x1f83d9ab, 0xfb41bd6b, 0x5be0cd19, 0x137e2179,
];
const SHA384_START = [
  0xcbbb9d5d, 0xc1059ed8, 0x629a292a, 0x367cd507, 0x9159015a, 0x3070dd17, 0x152fecd8, 0xf70e5939,
  0x67332667, 0xffc00b31, 0x8eb44a87, 0x68581511, 0xdb0c2e0d, 0x64f98fa7, 0x47b5481d, 0xbefa4fa4,
];

const makers: Record<string, () => Digest> = {
  md5: () => new Md5(),
  sha1: () => new Sha1(),
  sha224: () => new Sha256(28, SHA224_START),
  sha256: () => new Sha256(32, SHA256_START),
  sha384: () => new Sha512(48, SHA384_START),
  sha512: () => new Sha512(64, SHA512_START),
};

/** The hash function with this name, in any of the ways that OpenSSL writes it. */
export function makeDigest(name: string): Digest | undefined {
  const plain = name.toLowerCase().replace(/^rsa-/, '').replace(/withrsaencryption$/, '').replace(/^sha2?-/, 'sha');
  return Object.hasOwn(makers, plain) ? makers[plain]!() : undefined;
}
