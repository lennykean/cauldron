import type { FoundImage } from '@cauldron/api-client';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bestFirst, worthOffering } from './known-images.ts';

const image = (name: string, star_count = 0, is_official = false): FoundImage => ({ name, description: '', star_count, is_official });
const names = (found: FoundImage[]) => found.map(({ name }) => name);

test('what somebody has typed comes first, and then what most people use', () => {
  const found = [image('one/cache'), image('two/cache', 7), image('big/cache', 900), image('cached', 3, true), image('cache', 1)];
  assert.deepEqual(names(bestFirst(found, 'cache')), ['cache', 'cached', 'big/cache', 'two/cache', 'one/cache']);
});

test('nobody is led to an image that could be from anybody', () => {
  assert.deepEqual(names(worthOffering([image('one/cache', 9), image('big/cache', 10), image('cache', 0, true)])), ['big/cache', 'cache']);
});
