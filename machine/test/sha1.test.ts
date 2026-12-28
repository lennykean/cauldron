import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { test } from 'node:test';
import { sha1 } from '../src/sha1.ts';

test('is the same as in Node, for all lengths around the ends of blocks', () => {
  for (let length = 0; length < 200; length++) {
    const data = randomBytes(length);
    assert.equal(Buffer.from(sha1(data)).toString('hex'), createHash('sha1').update(data).digest('hex'), `${length} bytes`);
  }
});
