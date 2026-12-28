// Who got no memory, see refusals.ts.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Refusals, type Asking } from '../src/refusals.ts';

const asking = (memory: number, asked = 100): Asking => ({ container: 1, what: 'program', memory, asked });

test('names a program that has ended by the time that there is no memory for it', () => {
  let programs = new Map([[7, { pid: 12, program: 'go' }]]);
  const refusals = new Refusals(({ memory }) => programs.get(memory));
  refusals.begin(asking(7));
  programs = new Map();
  refusals.add(asking(7), 'abc');
  const [{ at, ...first }] = refusals.list();
  assert.deepEqual(first, { container: 'abc', what: 'program', pid: 12, program: 'go', asked: 100 });
  assert.ok(Math.abs(at - Date.now()) < 5000, 'the time is one of the clock');
});

test('one that tries again and again is there once, with the last time', () => {
  const refusals = new Refusals(({ memory }) => ({ pid: memory, program: memory === 9 ? 'sh' : 'make' }));
  for (const memory of [7, 9, 8]) refusals.add(asking(memory), 'abc');
  assert.deepEqual(refusals.list().map(({ pid }) => pid), [9, 8]);
});

test('a container that could not start is there until it starts again', () => {
  const refusals = new Refusals(() => undefined);
  refusals.add({ container: 1, what: 'start', memory: 0, asked: 0 }, 'abc');
  refusals.add({ container: 2, what: 'start', memory: 0, asked: 0 }, 'def');
  refusals.forget(1);
  const [{ at: _, ...left }, ...others] = refusals.list();
  assert.deepEqual([left, others], [{ container: 'def', what: 'start' }, []]);
});
