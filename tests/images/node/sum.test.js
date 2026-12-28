const test = require('node:test');
const assert = require('node:assert');

test('adds', () => assert.equal(1 + 2, 3));
test('waits', async (t) => {
  await t.test('inside', () => new Promise((resolve) => setTimeout(resolve, 10)));
});
test('uses a mock', (t) => {
  const fn = t.mock.fn((x) => x * 2);
  assert.equal(fn(4), 8);
  assert.equal(fn.mock.callCount(), 1);
});
test('is skipped', { skip: true }, () => assert.fail());
