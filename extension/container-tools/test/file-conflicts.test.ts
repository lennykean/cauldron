// A conflict can be the only clue to where a newer version was saved.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { errorResponse, jsonResponse } from '@cauldron/api-client';
import { filesThrough } from '../src/files.ts';

for (const [message, code] of [
  ['/plan.md changed. Check /.cauldron-7d12 too', 'Unavailable'],
  ['/plan.md changed. Its previous contents are at /.cauldron-7d12', 'Unavailable'],
  ['/plan.md changed during the copy', 'Unavailable'],
  ['Incomplete copy of /plan.md', 'Unavailable'],
  ['Incomplete copy of /This is a folder', 'Unavailable'],
  ['Incomplete copy of /This is not a folder', 'Unavailable'],
  ['/plan.md is a folder', 'FileIsADirectory'],
  ['/plan.md is not a folder', 'FileNotADirectory'],
  ['There is already /plan.md', 'FileExists'],
] as const) {
  test(message, async () => {
    const place = { volume: 'notes' };
    const files = await filesThrough({
      async request({ method, path }) {
        if (method === 'GET') return jsonResponse(200, []);
        assert.match(path, /\/files\/(move|copy)\?/);
        return errorResponse(409, message);
      },
    })(place);
    await assert.rejects(files.rename(place, '/draft', '/plan.md', { overwrite: true }), { code, message });
    await assert.rejects(files.copy!(place, '/draft', place, '/plan.md', { overwrite: true, move: false }), { code, message });
  });
}

test('a file seen by the editor may be a folder containing a mount by the time of deletion', async () => {
  const place = { container: 'desk' };
  const message = '/entry includes a mounted file or folder. Choose a folder without mounts.';
  const calls: string[] = [];
  let replaceAfterStat = false;
  let mounted = false;
  const files = await filesThrough({
    async request({ method, path }) {
      calls.push(method);
      if (method === 'GET') {
        const reply = jsonResponse(200, [{ name: 'entry', type: 'file', size: 1, modified: 1 }]);
        if (replaceAfterStat) mounted = true;
        return reply;
      }
      assert.equal(method, 'DELETE');
      // The entry changed after the list reply. Only a checked delete sees the new mount.
      const checked = new URLSearchParams(path.split('?')[1]).get('checkMounts') === '1';
      if (mounted && checked) return errorResponse(409, message);
      return jsonResponse(200, {});
    },
  })(place);
  calls.length = 0;
  await files.delete(place, '/entry', { recursive: true });
  assert.deepEqual(calls, ['GET', 'DELETE']);
  calls.length = 0;
  replaceAfterStat = true;
  await assert.rejects(files.delete(place, '/entry', { recursive: true }), { code: 'Unavailable', message });
  assert.deepEqual(calls, ['GET', 'DELETE']);
});
