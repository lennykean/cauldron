import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CauldronClient, jsonResponse, type ApiRequest } from '../src/index.ts';

test('sends what docs/docker-api.md describes', async () => {
  const requests: string[] = [];
  const { runs } = new CauldronClient({
    async request({ method, path, body }: ApiRequest) {
      requests.push([method, path, body].filter(Boolean).join(' '));
      return jsonResponse(200, {});
    },
  });
  await runs.look('nginx:alpine');
  await runs.start({ name: 'web', settings: { Image: 'nginx' }, asks: ['KEY'] });
  await runs.answer('web', { KEY: 'x' });
  await runs.answer('db', { APP_MODE: 'dev' }, { container: 'original', finishedAt: '2026-01-01T00:00:00.000000001Z' });
  await runs.cancel('web');
  assert.deepEqual(requests, [
    'GET /cauldron/v1/look?image=nginx%3Aalpine',
    'POST /cauldron/v1/runs/start {"name":"web","settings":{"Image":"nginx"},"asks":["KEY"]}',
    'POST /cauldron/v1/runs/answer {"name":"web","variables":{"KEY":"x"}}',
    'POST /cauldron/v1/runs/answer {"name":"db","variables":{"APP_MODE":"dev"},"container":"original","finishedAt":"2026-01-01T00:00:00.000000001Z"}',
    'POST /cauldron/v1/runs/cancel {"name":"web"}',
  ]);
});
