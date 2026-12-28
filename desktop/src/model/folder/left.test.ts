import assert from 'node:assert/strict';
import { test } from 'node:test';
import { hasUnreadable, shortened, withUnreadable } from './left.ts';

const reason = 'could not be read';
const earlier = shortened([{ path: 'node_modules', isFolder: true, reason: 'forThisPc' }]);
const lengthOf = (entries: object[]) => new TextEncoder().encode(JSON.stringify(entries)).length;

test('the project names what somebody went on without, before the rest', () => {
  assert.deepEqual(withUnreadable(['a', 'b'], earlier), [{ path: 'a', reason }, { path: 'b', reason }, ...earlier]);
  assert.ok(hasUnreadable(withUnreadable(['a'], earlier)));
  assert.ok(!hasUnreadable(earlier));
});

test('the number is right, also if there is no room for all names', () => {
  const many = withUnreadable(Array.from({ length: 1243 }, (_, i) => `d/${i}`), earlier);
  assert.deepEqual(many.slice(9), [{ path: 'd/9', reason }, { path: 'and 1,233 more files', reason }, ...earlier]);
  const long = withUnreadable([...'abc'].map((name) => name.repeat(1500)), earlier);
  assert.deepEqual(long.map(({ path }) => path.slice(0, 11)), ['aaaaaaaaaaa', 'bbbbbbbbbbb', 'and 1 more ', 'node_module']);
  assert.equal(withUnreadable(['x'.repeat(5000), 'y'], [])[0]!.path, '2 files');
});

test('the engine takes what is left', () => {
  const full = shortened(Array.from({ length: 90 }, (_, i) => ({ path: `${i}`, isFolder: false, reason: 'ignored' })));
  assert.equal(full.length, 50);
  assert.equal(withUnreadable(['a'], full).length, 50);
  assert.ok(lengthOf(shortened(Array.from({ length: 40 }, (_, i) => ({ path: '風'.repeat(100) + i, isFolder: false, reason: 'ignored' })))) <= 4096);
});
