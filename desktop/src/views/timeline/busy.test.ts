import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Moment } from '@cauldron/api-client';
import { busyOf } from './busy.ts';

const moment = (time: number, cpu: number, cause: Moment['cause'] = 'time') => ({ time, cpu, cause }) as Moment;

test('the moments know how busy the machine was', () => {
  const busy = busyOf([moment(0, 9999), moment(1000, 500), moment(1500, 0, 'file'), moment(3000, 4000)]);
  assert.equal(busy(0, 1000), 0.5);
  assert.equal(busy(1000, 3000), 2);
  assert.equal(busy(500, 1500), 1.25);
  assert.equal(busy(200, 300), 0.5);
  // Before the first moment, and after the last one.
  assert.equal(busy(-500, 0), undefined);
  assert.equal(busy(3000, 4000), undefined);
});

test('since the last moment, it comes from what the page has seen', () => {
  const asked: number[][] = [];
  const busy = busyOf([moment(0, 0), moment(1000, 1000)], { read: (from, to) => (asked.push([from, to]), { mean: 3, max: 4 }) });
  assert.equal(busy(1000, 2000), 3);
  assert.equal(busy(0, 2000), 2);
  assert.equal(busy(0, 1000), 1);
  assert.deepEqual(asked, [[1000, 2000], [1000, 2000]]);
});

test('without moments, there is only what the page has seen', () => {
  assert.equal(busyOf([])(0, 10), undefined);
  assert.equal(busyOf([], { read: () => ({ mean: 1, max: 1 }) })(0, 10), 1);
});
