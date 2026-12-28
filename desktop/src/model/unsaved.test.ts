import assert from 'node:assert/strict';
import { test } from 'node:test';
import { wordsFor } from './unsaved.ts';

test('says what is not pushed, stashed and not committed', () => {
  assert.equal(wordsFor('1\nmain\n2\n1\n'), '2 unpushed commits, 1 uncommitted file');
  assert.equal(wordsFor('      3\nmain\n0\n1\n'), '3 uncommitted files');
  assert.equal(wordsFor('0\nmain\n0\n1\n'), 'all pushed');
  assert.equal(wordsFor('0\nmain\n0\n0\n'), 'no remote');
  assert.equal(wordsFor('0\nmain\n0\n1\n1\n'), '1 stash');
  assert.equal(wordsFor('0\nmain\n0\n1\n2\n'), '2 stashes');
  assert.equal(wordsFor('1\nHEAD\n1\n1\n2\n'), '1 unpushed commit, 2 stashes, 1 uncommitted file');
  assert.throws(() => wordsFor(''));
});
