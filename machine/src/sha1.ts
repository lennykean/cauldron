// SHA-1, for the handshake of WebSockets. `crypto.subtle` has it, too, but is missing where VS Code runs its
// extensions. Nothing here depends on it being hard to forge.

export function sha1(data: Uint8Array): Uint8Array {
  const words = new Uint32Array(((data.length + 72) >> 6) * 16);
  data.forEach((byte, i) => (words[i >> 2]! |= byte << (24 - (i % 4) * 8)));
  words[data.length >> 2]! |= 0x80 << (24 - (data.length % 4) * 8);
  words[words.length - 2] = data.length / 2 ** 29;
  words[words.length - 1] = data.length * 8;
  const state = new Uint32Array([0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476, 0xc3d2e1f0]);
  const turn = (value: number, by: number) => (value << by) | (value >>> (32 - by));
  const w = new Uint32Array(80);
  for (let block = 0; block < words.length; block += 16) {
    let [a, b, c, d, e] = state as unknown as [number, number, number, number, number];
    for (let i = 0; i < 80; i++) {
      w[i] = i < 16 ? words[block + i]! : turn(w[i - 3]! ^ w[i - 8]! ^ w[i - 14]! ^ w[i - 16]!, 1);
      const [mix, constant] =
        i < 20 ? [(b & c) | (~b & d), 0x5a827999] : i < 40 ? [b ^ c ^ d, 0x6ed9eba1] : i < 60 ? [(b & c) | (b & d) | (c & d), 0x8f1bbcdc] : [b ^ c ^ d, 0xca62c1d6];
      [a, b, c, d, e] = [(turn(a, 5) + mix + e + constant + w[i]!) | 0, a, turn(b, 30), c, d];
    }
    [a, b, c, d, e].forEach((value, i) => (state[i]! += value));
  }
  return Uint8Array.from({ length: 20 }, (_, i) => state[i >> 2]! >>> (24 - (i % 4) * 8));
}
