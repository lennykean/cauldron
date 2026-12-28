import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import type { ApiRequest, Connection, PullMessage } from '@cauldron/api-client';

/** Docker can report fewer layers than the image contains. Count what it told the panel. */
export function watchPull(t: TestContext, docker: Connection): () => PullMessage[] {
  const chunks: Uint8Array[] = [];
  const send = docker.request.bind(docker);
  t.mock.method(docker, 'request', async (call: ApiRequest) => {
    const response = await send(call);
    if (call.method === 'POST' && call.path.includes('/images/create?')) {
      response.body = response.body.pipeThrough(new TransformStream({
        transform(chunk, controller) {
          chunks.push(chunk);
          controller.enqueue(chunk);
        },
      }));
    }
    return response;
  });
  return () => Buffer.concat(chunks).toString().trim().split('\n').map((line) => JSON.parse(line));
}

export function checkProgress(image: string, messages: PullMessage[], seen: string[]): void {
  const announced = new Set<string>();
  const completed = new Set<string>();
  for (const { id, status } of messages) {
    if (!id) continue;
    if (status === 'Pulling fs layer' || status === 'Already exists') announced.add(id);
    if (status === 'Pull complete' || status === 'Already exists') completed.add(id);
  }
  assert.deepEqual(completed, announced, 'every layer that Docker announced finished');
  const layers = announced.size;
  assert.ok(layers > 0 && layers <= 7, `Docker announced ${layers} layers`);

  const report = seen.join('\n');
  const title = `Pulling ${image}`;
  const steps = seen.filter((text) => text !== title).map((text) => {
    assert.ok(text.startsWith(title), report);
    const match = /^: (\d+) of (\d+) layers, (\d+)%$/.exec(text.slice(title.length));
    assert.ok(match, report);
    return match.slice(1).map(Number);
  });
  assert.ok(steps.filter(([, total]) => total === layers).length > 5, report);
  for (const column of [0, 1, 2]) steps.reduce((before, after) => (assert.ok(after[column] >= before[column], report), after));
  assert.deepEqual(steps.at(-1), [layers, layers, 100], report);
}
