// An object that lives in another thread. Here, the other thread is only the other end of a channel.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { connect, serve } from '../../web/remote.ts';

interface Counter {
  count(news: (step: number) => void, signal: AbortSignal): Promise<string>;
}

const counter: Counter = {
  count: (news, signal) =>
    new Promise((_, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason));
      for (const step of [1, 2, 3]) news(step);
    }),
};

test('nobody is called back after an abort, not even by what was on its way', async (t) => {
  const { port1, port2 } = new MessageChannel();
  t.after(() => port1.close());
  serve(port1, counter);
  const remote = await connect<Counter>(port2);
  const heard: number[] = [];
  const stop = new AbortController();
  const counting = remote.count((step) => {
    heard.push(step);
    stop.abort();
  }, stop.signal);
  await assert.rejects(counting, { name: 'AbortError' });
  assert.deepEqual(heard, [1]);
});

test('releasing a remote handle frees its resources once', async (t) => {
  const { port1, port2 } = new MessageChannel();
  t.after(() => port1.close());
  let released = 0;
  const runtime = {
    async exec() {
      return { release() { released++; } };
    },
    async count() {
      return released;
    },
  };
  serve(port1, runtime);
  const remote = await connect<typeof runtime>(port2);
  const process = await remote.exec();
  process.release();
  process.release();
  assert.equal(await remote.count(), 1);
});
