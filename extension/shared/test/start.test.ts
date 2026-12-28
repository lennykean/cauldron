import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { CauldronClient, DockerClient, ServiceOutline } from '@cauldron/api-client';
import { pageOf, startContainer } from '../src/index.ts';

function service(name: string, port: string, dependsOn: string[] = [], more: Partial<ServiceOutline> = {}): ServiceOutline {
  const [published, target] = port.split(':');
  return {
    name,
    range: { file: 'compose.yaml', line: 1, column: 1, endLine: 1, endColumn: 1 },
    image: 'x',
    profiles: [],
    enabled: true,
    scale: 1,
    dependsOn: dependsOn.map((service) => ({ service, condition: 'service_started' as const, required: true })),
    ports: port ? [{ address: '', published: published!, target: Number(target), protocol: 'tcp' }] : [],
    ...more,
  };
}

test('the preview shows the front end, wherever it is in the file', () => {
  const db = service('db', '5432:5432');
  const api = service('api', '8000:8000', ['db']);
  assert.equal(pageOf([db, api, service('web', '5173:5173', ['api'])]), 5173);
  // Nobody has said what depends on what.
  assert.equal(pageOf([service('api', '8000:8000'), service('web', '5173:5173')]), 5173);
  assert.equal(pageOf([api, service('web', '9000:9000', ['api'])]), 9000);
  assert.equal(pageOf([db, api]), 8000);
  assert.equal(pageOf([db]), undefined);
  assert.equal(pageOf([api, service('web', '5173:5173', ['api'], { enabled: false })]), 8000);
});

test('a service starts with what it depends on, and another container alone', async () => {
  const done: unknown[] = [];
  let end = { type: 'end', code: 0 } as object;
  const docker = { containers: { start: async (id: string) => void done.push(id) } } as unknown as DockerClient;
  const cauldron = {
    projects: {
      start: async (...args: unknown[]) => (done.push(args), new ReadableStream({ start: (it) => (it.enqueue(end), it.close()) })),
    },
  } as unknown as CauldronClient;
  const Labels = { 'com.docker.compose.project': 'shop', 'com.docker.compose.service': 'web' };
  await startContainer({ docker, cauldron }, { Id: 'one', Labels: {} });
  await startContainer({ docker, cauldron }, { Id: 'two', Labels });
  assert.deepEqual(done, ['one', [{ name: 'shop' }, { services: ['web'] }]]);
  end = { type: 'end', code: 1, error: 'no image' };
  await assert.rejects(startContainer({ docker, cauldron }, { Id: 'two', Labels }), /no image/);
});
