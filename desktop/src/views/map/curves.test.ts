import assert from 'node:assert/strict';
import { test } from 'node:test';
import { distanceTo, hang, pointOn, sagAround, sagOf } from './curves.ts';

const at = (x: number, y: number, radius = 40) => ({ x, y, radius });

test('threads leave a container on the side where the other one is', () => {
  const [left, right] = [at(0, 0), at(300, 60)];
  assert.deepEqual([hang(left, right, 10)[0], hang(left, right, 10)[3]], [{ x: 40, y: 0 }, { x: 260, y: 60 }]);
  assert.deepEqual([hang(right, left, 10)[0], hang(right, left, 10)[3]], [{ x: 260, y: 60 }, { x: 40, y: 0 }]);
  // One below the other: both ends are on the right.
  const [from, , , to] = hang(at(0, 0), at(5, 200), 0);
  assert.deepEqual([from, to], [{ x: 40, y: 0 }, { x: 45, y: 200 }]);
});

test('threads hang down, and the next ones below the first', () => {
  const [a, b] = [at(0, 0), at(300, 0)];
  const lowest = (index: number) => pointOn(hang(a, b, sagOf(20, index)), 0.5).y;
  assert.ok(lowest(0) > 10);
  assert.ok(lowest(1) > lowest(0) + 3);
});

test('threads go around containers in between, and around their names', () => {
  const [a, between, b] = [at(0, 0), at(200, 0), at(400, 0)];
  const curve = hang(a, b, sagAround(a, b, [a, between, b]));
  assert.ok(distanceTo(curve, between) > between.radius + 5);
  const name = { x: 200, y: 40 + 16 };
  assert.ok(distanceTo(curve, name) > 10, `${distanceTo(curve, name)} from its name`);
  assert.equal(sagAround(a, b, [a, b, at(200, 900)]), sagAround(a, b, []));
});

test('the distance to a thread', () => {
  const curve = hang(at(0, 0), at(300, 0), 30);
  for (const t of [0, 0.3, 0.77, 1]) assert.ok(distanceTo(curve, pointOn(curve, t)) < 0.6);
  const middle = pointOn(curve, 0.5);
  assert.ok(Math.abs(distanceTo(curve, { x: middle.x, y: middle.y + 25 }) - 25) < 0.6);
});
