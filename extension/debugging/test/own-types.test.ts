// A debugger that somebody has installed takes its types from ours, and gives them back.

import { deepEqual } from 'node:assert/strict';
import { test } from 'node:test';
import { OwnTypes } from '../src/own-types.ts';

test('leaves a type to an installed debugger, and takes it back', () => {
  const ours = new Set<string>();
  let begun = 0;
  const types = new OwnTypes(['debugpy', 'python'], (type) => {
    begun++;
    ours.add(type);
    return { dispose: () => ours.delete(type) };
  });
  types.leaveTo([]);
  deepEqual([...ours], ['debugpy', 'python']);
  types.leaveTo(['debugpy', 'go']);
  deepEqual([...ours], ['python']);
  types.leaveTo(['go']);
  deepEqual([...ours], ['python', 'debugpy']);
  deepEqual(begun, 3);
  types.dispose();
  deepEqual([...ours], []);
});
