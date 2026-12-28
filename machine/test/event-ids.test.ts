import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EventIds } from '../src/event-ids.ts';

/** Sends a stream through in pieces of this size, and returns what is remembered. */
async function lastId(text: string, size = Infinity, breaks = false): Promise<string | null> {
  const ids = new EventIds();
  const bytes = Buffer.from(text);
  let at = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (at < bytes.length) controller.enqueue(new Uint8Array(bytes.subarray(at, (at += size))));
      else if (breaks) controller.error(new Error('gone'));
      else controller.close();
    },
  });
  const passed = await new Response(ids.watch('key', stream)).text().catch(() => null);
  if (!breaks) assert.equal(passed, text);
  const id = ids.take('key');
  assert.equal(ids.take('key'), null);
  return id && Buffer.from(id, 'latin1').toString();
}

test('remembers the last event of a stream', async () => {
  const cases: [stream: string, id: string | null][] = [
    ['id: 1\ndata: x\n\nid: 2\ndata: y\n\n', '2'],
    ['id:7\r\ndata: x\r\n\r\n', '7'],
    ['id: a b: c\rdata: x\r\r', 'a b: c'],
    ['id: ü\ndata: x\n\n', 'ü'],
    ['data: no id\n\n', null],
    // This event never ended, so the page has not seen it.
    ['id: 1\ndata: x\n\nid: 2\ndata: y\n', '1'],
    // An event without an ID does not change it, and an empty one takes it back.
    ['id: 1\ndata: x\n\ndata: y\n\n', '1'],
    ['id: 1\ndata: x\n\nid\ndata: y\n\n', null],
    ['idea: 5\nid: 4\n\n', '4'],
    [`id: 1\ndata: ${'x'.repeat(10_000)}\n\nid: 2\n\n`, '2'],
  ];
  for (const [stream, id] of cases) {
    for (const size of [Infinity, 1, 3]) assert.equal(await lastId(stream, size), id, `${JSON.stringify(stream.slice(0, 50))} in pieces of ${size}`);
  }
  assert.equal(await lastId('id: 1\n\nid: 2\n\n', 7, true), '2');
});

test('forgets a stream that the page has closed, and old ones', async () => {
  const ids = new EventIds();
  const stream = () => new Blob(['id: 1\n\n']).stream();
  const reader = ids.watch('closed', stream()).getReader();
  await reader.read();
  await reader.cancel();
  assert.equal(ids.take('closed'), null);
  for (let i = 0; i < 150; i++) await new Response(ids.watch(`${i}`, stream())).text();
  assert.equal(ids.take('0'), null);
  assert.equal(ids.take('149'), '1');
});
