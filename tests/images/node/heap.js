// Keeps the garbage collector busy, which has threads of its own.
const v8 = require('node:v8');

const kept = [];
for (let round = 0; round < 100; round++) {
  const objects = Array.from({ length: 20_000 }, (_, i) => ({ i, text: `object ${i}`, next: null }));
  for (let i = 1; i < objects.length; i++) objects[i].next = objects[i - 1];
  if (round % 10 === 0) kept.push(objects);
}
console.log(kept.reduce((sum, objects) => sum + objects.length, 0), v8.getHeapStatistics().number_of_native_contexts);
const buffers = Array.from({ length: 200 }, (_, i) => Buffer.alloc(1 << 20, i));
console.log(buffers.reduce((sum, buffer) => sum + buffer[12345], 0));
const weak = new WeakRef({ gone: true });
setTimeout(() => {
  global.gc();
  console.log(weak.deref(), process.memoryUsage().heapUsed < 300e6);
}, 10);
