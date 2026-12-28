import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Item } from './folder/folder.ts';
import { markOf } from './folder/mark.ts';

const item = (path: string, text: string): Item => ({ path, file: new File([text], path) });

test('only the same files have the same mark', async () => {
  const files = [item('compose.yaml', 'services: {}'), item('web/index.html', 'Hello')];
  const mark = await markOf(files);
  assert.match(mark!, /^[0-9a-f]{64}$/);
  // The order says nothing, and neither does a folder.
  assert.equal(await markOf([{ path: 'web' }, ...files.toReversed()]), mark);
  // The same name and the same size.
  assert.notEqual(await markOf([files[0]!, item('web/index.html', 'Other')]), mark);
  assert.notEqual(await markOf([...files, item('.env', '')]), mark);
  assert.equal(await markOf([]), undefined);
});
