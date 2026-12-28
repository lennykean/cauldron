import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CauldronClient, jsonResponse } from '../src/index.ts';

test('the current limits can be applied without posting the read-only status', async () => {
  const limits = { cpus: 4, memory: 4 * 2 ** 30 };
  const client = new CauldronClient({
    async request({ method, path, body }) {
      assert.equal(path, '/cauldron/v1/machine/limits');
      if (method === 'GET') return jsonResponse(200, { ...limits, configured: false });
      assert.equal(method, 'POST');
      assert.deepEqual(JSON.parse(body!), limits);
      return jsonResponse(200, limits);
    },
  });
  const current = await client.machineLimits();
  assert.equal(current.configured, false);
  assert.deepEqual(await client.setMachineLimits(current), limits);
});

test('removing a budget returns the initial machine without applying its nominal values', async () => {
  const initial = { cpus: 4, memory: 4 * 2 ** 30, configured: false };
  const { signal } = new AbortController();
  const client = new CauldronClient({
    async request(request) {
      assert.equal(request.path, '/cauldron/v1/machine/limits');
      assert.equal(request.method, 'DELETE');
      assert.equal(request.body, undefined);
      assert.equal(request.signal, signal);
      return jsonResponse(200, initial);
    },
  });
  assert.deepEqual(await client.resetMachineLimits({ signal }), initial);
});
