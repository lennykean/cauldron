import { deepEqual } from 'node:assert/strict';
import { test } from 'node:test';
import { hasAll } from '../src/running/search.ts';

test('finds the names of files between zero bytes, also where two parts of a program meet', async () => {
  const program = new TextEncoder().encode('\0\0/workspaces/shöp\0\n\0src/main.rs\0');
  const inParts = (size: number) => new ReadableStream<Uint8Array>({
    start(stream) {
      for (let at = 0; at < program.length; at += size) stream.enqueue(program.subarray(at, at + size));
      stream.close();
    },
  });
  for (const size of [1, 7, 1000]) {
    deepEqual(await hasAll(inParts(size), ['/workspaces/shöp', 'src/main.rs']), true);
    deepEqual(await hasAll(inParts(size), ['/workspaces/shöp', 'src/add.rs']), false);
  }
});
