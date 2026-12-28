// Reads a static program for Linux: what goes where in memory, and the addresses of its functions.

export function readElf(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const u16 = (at) => view.getUint16(at, true);
  const u32 = (at) => view.getUint32(at, true);
  const u64 = (at) => Number(view.getBigUint64(at, true));
  if (u32(0) !== 0x464c457f) throw new Error('This is not an ELF file');
  const parts = Array.from({ length: u16(56) }, (_, i) => u64(32) + i * u16(54))
    .filter((at) => u32(at) === 1)
    .map((at) => ({
      address: u64(at + 16),
      size: u64(at + 40),
      isCode: (u32(at + 4) & 1) !== 0,
      data: bytes.subarray(u64(at + 8), u64(at + 8) + u64(at + 32)),
    }));
  const sections = Array.from({ length: u16(60) }, (_, i) => u64(40) + i * u16(58));
  const symbols = new Map();
  for (const at of sections.filter((at) => u32(at + 4) === 2)) {
    const names = u64(sections[u32(at + 40)] + 24);
    for (let symbol = u64(at + 24); symbol < u64(at + 24) + u64(at + 32); symbol += 24) {
      const start = names + u32(symbol);
      const name = new TextDecoder().decode(bytes.subarray(start, bytes.indexOf(0, start)));
      const isFunction = (bytes[symbol + 4] & 15) === 2;
      if (isFunction) symbols.set(name, { address: u64(symbol + 8), size: u64(symbol + 16) });
    }
  }
  return { parts, symbols };
}
