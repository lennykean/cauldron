// The bytes of `v8.serialize`, and what comes back.
const v8 = require('node:v8');
const { inspect } = require('node:util');

class Shape { constructor() { this.sides = 3; } }
const ring = { name: 'ring' };
ring.self = ring;
const shared = [1];
const holes = [1, , 3];
const named = Object.assign([1, 2], { extra: true });
const memory = new ArrayBuffer(4);
const failure = new TypeError('wrong', { cause: { code: 7 } });
failure.stack = 'TypeError: wrong\n    at nowhere';

const values = {
  simple: [undefined, null, true, false, 0, -0, 1, -1, 2147483647, -2147483648, 2147483648, 1.5, NaN, Infinity],
  bigints: [0n, 1n, -1n, 2n ** 70n, -(2n ** 64n)],
  texts: ['', 'plain', 'naïve', 'zwölf 🎄', '日本語', 'x日'],
  objects: { a: 1, 7: 'index', nested: { list: [] }, shape: new Shape() },
  ring,
  twice: [shared, shared],
  holes, named,
  dates: [new Date(1e12), new Date(NaN)],
  boxes: [Object(true), Object(false), Object(3), Object('text'), Object(5n)],
  patterns: [/a+/gi, /[\p{L}--[a]]/v, /x/dmsuy],
  collections: [new Map([['a', { b: 1 }], [2, new Set([1, 'x'])]]), new Set()],
  memories: [memory, new Uint8Array([1, 2, 3]), Buffer.from('buffer'), new Float64Array([1.5]), new DataView(memory, 1, 2), new BigInt64Array([5n])],
  failure,
};
for (const [name, value] of Object.entries(values)) {
  const data = v8.serialize(value);
  console.log(name, data.toString('hex'));
  console.log(' ', inspect(v8.deserialize(data), { depth: 6 }));
}
for (const value of [() => {}, Symbol('s'), { deep: [new WeakMap()] }, Promise.resolve()]) {
  try {
    v8.serialize(value);
    console.log('no error');
  } catch (error) {
    console.log(error.name, error.message);
  }
}

const raw = new v8.Serializer();
raw.writeHeader();
raw.writeUint32(300);
raw.writeUint64(5, 6);
raw.writeDouble(2.5);
raw.writeRawBytes(Buffer.from('raw'));
raw.writeValue(new Uint16Array([1, 2]));
const data = raw.releaseBuffer();
console.log(data.toString('hex'));
const reader = new v8.Deserializer(data);
console.log(reader.readHeader(), reader.getWireFormatVersion(), reader.readUint32(), reader.readUint64(), reader.readDouble(), String(reader.readRawBytes(3)), reader.readValue());
for (const broken of ['', 'ff', 'ff0f', 'ff0f6f', 'ff0f4105', 'ff0f5e09', 'ff63']) {
  try {
    console.log(broken, v8.deserialize(Buffer.from(broken, 'hex')));
  } catch (error) {
    console.log(broken, error.message);
  }
}

// Of every length, so that each part once comes where the memory has to grow.
{
  const v8 = require('v8');
  const wrong = [];
  for (let length = 0; length < 1100; length++) {
    const value = { text: 'x'.repeat(length), list: [1, true, null, 'end'], data: new Uint8Array(length % 700).fill(length) };
    if (JSON.stringify(v8.deserialize(v8.serialize(value))) !== JSON.stringify(value)) wrong.push(length);
  }
  console.log('growing', wrong);
}
