// What takes the room on the disk: which store belongs to what.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { storedThings, storeName, volumeName } from '../src/stored.ts';

const ID = 'ab'.repeat(32);

test('stores of the same thing are one entry, and those of nobody keep their names', () => {
  const sizes: [string, number][] = [
    [`container-${ID}.index`, 10], [`container-${ID}.data`, 4096], [`container-${ID}.json`, 7],
    ['volume-+my+data.v2.index', 20], ['volume-+my+data.v2.data', 8192],
    [`layer-${ID}.tar`, 1000], [`layer-${ID}.index`, 30], [`image-${ID}.index`, 40], [`image-${ID}.json`, 5],
    ['moments.data', 100], ['moments.plan', 1], ['gone-3', 50],
    ['suspend.epoch', 64], ['suspend-g1.commit', 12], ['suspend-g1.json', 40], ['suspend-g1.mem', 200],
    ['suspend-g1-delta.data', 30], ['suspend-g1-gone-0', 10],
    ['images-0', 60], [`copy-container-${ID}.index`, 9],
  ];
  assert.deepEqual(storedThings(sizes), [
    { kind: 'container', id: ID, size: 4113 },
    { kind: 'volume', id: 'MyData.v2', size: 8212 },
    { kind: 'layer', id: `sha256:${ID}`, size: 1030 },
    { kind: 'image', id: `sha256:${ID}`, size: 45 },
    { kind: 'moments', id: '', size: 507 },
    { kind: 'other', id: 'images-0', size: 60 },
    { kind: 'other', id: `copy-container-${ID}.index`, size: 9 },
  ]);
});

test('the name of a volume survives the way to the disk and back', () => {
  for (const name of ['data', 'MyData', 'ABC', 'a-B_c.D1', '.host']) assert.equal(volumeName(storeName(name)), name);
});
