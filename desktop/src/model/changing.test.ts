import assert from 'node:assert/strict';
import { test } from 'node:test';
import { changedWords } from './changing.ts';

test('the row names what somebody has changed', () => {
  const changed = { Env: ['MODE', 'PATH', 'PATHS'], Ports: ['9090'] };
  assert.equal(changedWords(changed), 'variables or ports');
  assert.equal(changedWords(changed, 'exec: "sh": executable file not found in $PATH'), 'PATH');
  assert.equal(changedWords(changed, 'Bind for 0.0.0.0:9090 failed: port is already allocated'), 'port 9090');
  assert.equal(changedWords(changed, 'something else'), 'variables or ports');
  assert.equal(changedWords({ Env: ['MODE'], Ports: ['80'] }), 'MODE and port 80');
  // Any free port has no number yet.
  assert.equal(changedWords({ Env: [], Ports: [] }), 'variables or ports');
});
