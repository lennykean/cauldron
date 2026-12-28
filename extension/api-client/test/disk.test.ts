import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CauldronClient, jsonResponse } from '../src/index.ts';

test('disk reset is separate from resizing and returns host capacity', async () => {
  const requests: unknown[] = [];
  const client = new CauldronClient({
    async request({ method, path, body }) {
      assert.equal(path, '/cauldron/v1/machine');
      assert.equal(method, 'POST');
      requests.push(JSON.parse(body!));
      return jsonResponse(200, { configured: requests.length === 1, size: 6e9, free: 5e9, used: 1e9 });
    },
  });
  assert.equal((await client.resizeDisk(6e9)).configured, true);
  assert.equal((await client.resetDiskSize()).configured, false);
  assert.deepEqual(requests, [{ space: { size: 6e9 } }, { resetDiskSize: true }]);
});
