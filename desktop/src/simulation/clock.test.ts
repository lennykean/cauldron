import assert from 'node:assert/strict';
import { test } from 'node:test';
import { RealClock } from './clock.ts';

const MAX_DELAY = 2_147_483_647;

test('a long sleep stays pending until its full scaled delay has passed', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const clock = new RealClock(8);
  t.mock.method(clock, 'now', Date.now);
  let calls = 0;
  clock.after(MAX_DELAY * 1000, () => calls++);
  t.mock.timers.tick(1);
  assert.equal(calls, 0);
  t.mock.timers.tick(MAX_DELAY - 1);
  assert.equal(calls, 0);
  t.mock.timers.tick(124 * MAX_DELAY - 1);
  assert.equal(calls, 0);
  t.mock.timers.tick(1);
  assert.equal(calls, 1);
  t.mock.timers.tick(MAX_DELAY);
  assert.equal(calls, 1);
});

test('cancelling a long timer stops the current wait, even after the first timer expires', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const clock = new RealClock(8);
  t.mock.method(clock, 'now', Date.now);
  const cancel = clock.tick(MAX_DELAY + 100, () => assert.fail('cancelled timer fired'));
  t.mock.timers.tick(MAX_DELAY);
  cancel();
  t.mock.timers.tick(100);
});
