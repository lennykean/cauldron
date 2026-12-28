import assert from 'node:assert/strict';
import { register } from 'node:module';
import { test } from 'node:test';

register(`data:text/javascript,${encodeURIComponent("export const resolve = (name, context, next) => (name === 'vscode' ? { url: 'data:text/javascript,', shortCircuit: true } : next(name, context));")}`);
const { linksIn } = await import('../src/space-links.ts');

test('the lines of docker system df lead to what they count', () => {
  assert.deepEqual(linksIn('Images          12        4         3.2GB     1.9GB (59%)'), [{ startIndex: 0, length: 6, find: 'image' }]);
  assert.deepEqual(linksIn('Local Volumes   3         1         40.1MB    0B (0%)'), [{ startIndex: 0, length: 13, find: 'volume' }]);
  assert.deepEqual(linksIn('Images are fun'), []);
  assert.deepEqual(linksIn('TYPE            TOTAL     ACTIVE    SIZE      RECLAIMABLE'), []);
});

test('a full disk is a link wherever a program says it', () => {
  assert.deepEqual(linksIn('cat: write error: No space left on device'), [{ startIndex: 18, length: 23, find: '' }]);
});
