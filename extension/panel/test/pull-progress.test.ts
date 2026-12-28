import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ApiRequest, ApiResponse, Connection } from '@cauldron/api-client';
import { checkProgress, watchPull } from './pull.ts';

test('watchPull records NDJSON pull messages without altering the response stream', async (t) => {
  const payload = '{"id":"a","status":"Pulling fs layer"}\n{"id":"a","status":"Pull complete"}\n';
  const docker: Connection = {
    async request(_call: ApiRequest): Promise<ApiResponse> {
      return {
        status: 200,
        headers: {},
        body: new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(payload));
            controller.close();
          },
        }),
      };
    },
  };
  const messages = watchPull(t, docker);
  const response = await docker.request({ method: 'POST', path: '/images/create?fromImage=nginx&tag=alpine' });
  const received = await new Response(response.body as ReadableStream<Uint8Array<ArrayBuffer>>).text();
  assert.equal(received, payload);
  assert.deepEqual(messages(), [
    { id: 'a', status: 'Pulling fs layer' },
    { id: 'a', status: 'Pull complete' },
  ]);
});

test('checkProgress accepts monotonic progress matching the layers Docker actually announced', () => {
  const image = 'nginx:1.27.5-alpine-slim';
  const messages = [
    ...['a', 'b', 'c', 'd', 'e', 'f'].map((id) => ({ id, status: 'Pulling fs layer' })),
    ...['a', 'b', 'c', 'd', 'e', 'f'].map((id) => ({ id, status: 'Pull complete' })),
  ];
  const seen = [
    `Pulling ${image}`,
    `Pulling ${image}: 0 of 6 layers, 10%`,
    `Pulling ${image}: 1 of 6 layers, 25%`,
    `Pulling ${image}: 2 of 6 layers, 40%`,
    `Pulling ${image}: 3 of 6 layers, 55%`,
    `Pulling ${image}: 4 of 6 layers, 75%`,
    `Pulling ${image}: 5 of 6 layers, 90%`,
    `Pulling ${image}: 6 of 6 layers, 100%`,
  ];
  checkProgress(image, messages, seen);
});

test('checkProgress rejects progress that skips completion or goes backward', () => {
  const image = 'nginx:1.27.5-alpine-slim';
  const messages = [
    { id: 'a', status: 'Pulling fs layer' },
    { id: 'a', status: 'Pull complete' },
  ];
  assert.throws(() => checkProgress(image, messages, [
    `Pulling ${image}: 0 of 1 layers, 50%`,
    `Pulling ${image}: 0 of 1 layers, 40%`,
    `Pulling ${image}: 1 of 1 layers, 100%`,
  ]));
});
