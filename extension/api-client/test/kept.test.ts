// What removing something gives back.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { freedWithout, type Kept, type KeptThing } from '../src/index.ts';

const image = (id: string, size: number, ...layers: string[]): KeptThing => ({
  kind: 'image', id, names: [id], project: null, size, layers, neededBy: [], isBusy: false, lastUsed: null, lastUser: null, returns: 'pull', isOurs: false,
});

test('a layer goes with the last thing that has it, and counts once', () => {
  const one = image('one', 1, 'base', 'own');
  const two = image('two', 2, 'base');
  const unknown = { ...image('three', 0), size: null };
  const kept: Kept = { total: null, things: [one, two, unknown], layers: [{ digest: 'base', size: 100 }, { digest: 'own', size: 10 }] };
  assert.equal(freedWithout(kept, new Set([one])), 11);
  assert.equal(freedWithout(kept, new Set([two])), 2);
  assert.equal(freedWithout(kept, new Set([one, two, unknown])), 113);
  assert.equal(freedWithout(kept, new Set()), 0);
});
