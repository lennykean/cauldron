// Our digests against those of the Node that runs this, for lengths around the size of a block and pieces of any size.
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomInt } from 'node:crypto';
import { test } from 'node:test';
import { makeDigest } from '../src/digests.ts';

for (const name of ['md5', 'sha1', 'sha224', 'sha256', 'sha384', 'sha512', 'RSA-SHA256', 'SHA-512']) {
  test(name, () => {
    for (const size of [0, 1, 55, 56, 63, 64, 65, 111, 112, 119, 127, 128, 129, 1000, 100_003]) {
      const data = randomBytes(size);
      const digest = makeDigest(name)!;
      for (let at = 0; at < size; ) {
        const next = Math.min(at + randomInt(1, 300), size);
        digest.update(data.subarray(at, next));
        at = next;
      }
      const wanted = createHash(name).update(data).digest('hex');
      for (const one of [digest, digest.copy()]) assert.equal(Buffer.from(one.digest()).toString('hex'), wanted, `${size} bytes`);
    }
  });
}
