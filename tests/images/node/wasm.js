// A module with a loop, memory and traps. V8 compiles it to arm64 code.
async function main() {
  const { instance } = await WebAssembly.instantiate(build());
  const { sum, div, load, memory } = instance.exports;
  console.log(sum(10_000_000), div(-7, 2));
  new Uint32Array(memory.buffer)[2] = 0xcafe;
  console.log(load(8).toString(16), memory.buffer.byteLength);
  for (const action of [() => div(1, 0), () => load(65536), () => load(-4)]) {
    try {
      action();
    } catch (error) {
      console.log(error.name, error.message);
    }
  }
  memory.grow(1);
  console.log(load(65536), memory.buffer.byteLength);
}

/** Functions: sum(n) adds all numbers up to n, div(a, b), and load(address). */
function build() {
  const text = (name) => [name.length, ...Buffer.from(name)];
  const section = (id, content) => [id, content.length, ...content];
  const code = (...body) => [body.length, ...body];
  return Uint8Array.from([
    0, 97, 115, 109, 1, 0, 0, 0,
    ...section(1, [2, 0x60, 1, 0x7f, 1, 0x7f, 0x60, 2, 0x7f, 0x7f, 1, 0x7f]),
    ...section(3, [3, 0, 1, 0]),
    ...section(5, [1, 0, 1]),
    ...section(7, [4, ...text('sum'), 0, 0, ...text('div'), 0, 1, ...text('load'), 0, 2, ...text('memory'), 2, 0]),
    ...section(10, [
      3,
      ...code(1, 1, 0x7f, 0x03, 0x40, 0x20, 0, 0x20, 1, 0x6a, 0x21, 1, 0x20, 0, 0x41, 1, 0x6b, 0x22, 0, 0x0d, 0, 0x0b, 0x20, 1, 0x0b),
      ...code(0, 0x20, 0, 0x20, 1, 0x6d, 0x0b),
      ...code(0, 0x20, 0, 0x28, 2, 0, 0x0b),
    ]),
  ]);
}

main();
