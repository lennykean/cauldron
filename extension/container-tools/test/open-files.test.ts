import assert from 'node:assert/strict';
import { test } from 'node:test';
import { OpenFiles } from '../src/open-files.ts';

const encode = (text: string) => new TextEncoder().encode(text);
const pieces = (...texts: string[]) =>
  new ReadableStream<Uint8Array>({
    start(controller) {
      for (const text of texts) controller.enqueue(encode(text));
      controller.close();
    },
  });

test('reads a file in pieces of another size than those that come', async () => {
  const files = new OpenFiles();
  let starts = 0;
  const id = await files.read(async () => (starts++, pieces('hel', 'lo ', '', 'world')));
  const into = new Uint8Array(4);
  let text = '';
  for (let position = 0; ; ) {
    const length = await files.readInto(id, position, into);
    if (!length) break;
    text += new TextDecoder().decode(into.subarray(0, length));
    position += length;
  }
  assert.equal(text, 'hello world');
  assert.equal(starts, 1);
  // Somewhere else, also before what it has read.
  assert.equal(await files.readInto(id, 7, into), 4);
  assert.equal(new TextDecoder().decode(into), 'orld');
  assert.equal(starts, 2);
  await files.close(id);
  await assert.rejects(files.readInto(id, 0, into), /not open/);
});

test('writes a file in pieces, and is done when the engine has it', async () => {
  const files = new OpenFiles();
  let written = '';
  const id = files.write(async (data) => {
    written = await new Response(data as ReadableStream<Uint8Array<ArrayBuffer>>).text();
  });
  const memory = encode('hello');
  await files.writeFrom(id, 0, memory);
  memory.fill(0);
  await assert.rejects(files.writeFrom(id, 100, memory), /from its start/);
  await files.writeFrom(id, 5, encode(' world'));
  await files.close(id);
  assert.equal(written, 'hello world');
});

test('says why the engine did not take a file', { timeout: 5000 }, async () => {
  const files = new OpenFiles();
  const refuse = async () => {
    throw new Error('No room');
  };
  const id = files.write(refuse);
  await assert.rejects(files.writeFrom(id, 0, encode('a')), /No room/);
  await assert.rejects(files.close(id), /No room/);
});
