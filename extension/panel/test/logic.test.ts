// How the panel turns output into lines.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { LogBuffer } from '../src/log-buffer.ts';

test('logs become lines, however they arrive', () => {
  const buffer = new LogBuffer();
  const add = (text: string | Uint8Array, stream: 'stdout' | 'stderr' = 'stdout') => buffer.add({ stream, data: typeof text === 'string' ? new TextEncoder().encode(text) : text });
  add('one\ntw');
  add('error\n', 'stderr');
  assert.deepEqual(buffer.unfinished, ['tw']);
  add('o\r\n\x1b[32mgr');
  add('een\x1b[0m\n10%\r20%\n');
  const euro = new TextEncoder().encode('5 €\n');
  add(euro.slice(0, 3));
  add(euro.slice(3));
  assert.deepEqual(buffer.blocks.flatMap(({ lines }) => lines), ['one', 'error', 'two', 'green', '20%', '5 €']);
});

test('old lines make room for new ones', () => {
  const buffer = new LogBuffer();
  for (let i = 0; i < 10; i++) buffer.add({ stream: 'stdout', data: new TextEncoder().encode(Array.from({ length: 1000 }, (_, n) => `${i * 1000 + n}\n`).join('')) });
  const lines = buffer.blocks.flatMap(({ lines }) => lines);
  assert.equal(lines.length, 5000);
  assert.equal(lines.at(-1), '9999');

  const endless = new LogBuffer();
  for (let i = 0; i < 100; i++) endless.add({ stream: 'stdout', data: new Uint8Array(1000).fill(120) });
  assert.ok(endless.unfinished.join('').length <= 16 * 1024, 'a line without an end does not grow forever');
});
