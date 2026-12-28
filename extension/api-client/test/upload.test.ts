import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ApiError, CauldronClient, streamOf } from '../src/index.ts';

const place = { volume: 'notes' };
const bytes = new TextEncoder().encode('a note');

// The answer can already be in the queue when a send fails.
function client(text: string, input = new WritableStream<Uint8Array>()) {
  return new CauldronClient({
    async request() {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          for (const byte of new TextEncoder().encode(text)) controller.enqueue(Uint8Array.of(byte));
          controller.close();
        },
      });
      return { status: 200, headers: {}, body, input };
    },
  });
}

test('an empty reply or an early success cannot hide a file that failed to read', async () => {
  await Promise.all(['', '{"ok":true}'].map(async (text, i) => {
    const cause = new DOMException('File disappeared', 'NotFoundError');
    const error = new Error(`Cannot read note-${i}.txt`, { cause });
    const data = new ReadableStream<Uint8Array>({ start(controller) { controller.error(error); } });
    await assert.rejects(client(text).files.unpack(place, '/', data), (reason) => reason === error);
  }));
});

const sendFailure = new Error('The connection was closed');
const failedWrite = (reply: string) =>
  client(reply, new WritableStream({ write() { throw sendFailure; } })).files.write(place, '/note', bytes);

test('a broken send with no complete reply reports the write error', async () => {
  await assert.rejects(failedWrite(''), (error) => error === sendFailure);
});

test('a truncated answer cannot hide a broken send', async () => {
  await assert.rejects(failedWrite('{"error":"No'), (error) => error === sendFailure);
  await assert.rejects(client('{"error":"No').files.write(place, '/note', bytes), SyntaxError);
});

test('the server’s explanation takes precedence if it stops reading', async () => {
  await assert.rejects(failedWrite('{"error":"No room for résumé"}'), (error) => error instanceof ApiError && error.message === 'No room for résumé');
});

test('a cancelled upload does not succeed with an empty reply', async () => {
  const stop = new AbortController();
  const input = new WritableStream<Uint8Array>({ write() { stop.abort(); } });
  const data = new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(bytes); } });
  await assert.rejects(client('', input).files.write(place, '/note', data, { signal: stop.signal }), (error) => error === stop.signal.reason);
});

test('a successful upload can return nothing or a name split across bytes', async () => {
  await client('').files.write(place, '/note', bytes);
  assert.deepEqual(await client('{"name":"résumé 🏠"}').state.open(streamOf(bytes)), { name: 'résumé 🏠' });
});
