import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fallbackListRow, nextListTarget } from '../src/list-keys.ts';

const rows = ['row-0', 'row-1', 'row-2'];
const controls = ['logs', 'stop', 'remove'];

test('moves between rows with ArrowDown, ArrowUp, Home and End', () => {
  assert.equal(nextListTarget(rows, 0, controls, -1, 'ArrowDown'), 'row-1');
  assert.equal(nextListTarget(rows, 2, controls, -1, 'ArrowDown'), 'row-2');
  assert.equal(nextListTarget(rows, 2, controls, -1, 'ArrowUp'), 'row-1');
  assert.equal(nextListTarget(rows, 0, controls, -1, 'ArrowUp'), 'row-0');
  assert.equal(nextListTarget(rows, 2, controls, -1, 'Home'), 'row-0');
  assert.equal(nextListTarget(rows, 0, controls, -1, 'End'), 'row-2');
  // From a button inside a row, vertical keys and Home/End move to the target row itself.
  assert.equal(nextListTarget(rows, 0, controls, 1, 'ArrowDown'), 'row-1');
  assert.equal(nextListTarget(rows, 2, controls, 2, 'ArrowUp'), 'row-1');
  assert.equal(nextListTarget(rows, 1, controls, 1, 'Home'), 'row-0');
  assert.equal(nextListTarget(rows, 0, controls, 1, 'End'), 'row-2');
});

test('moves between a row and its controls with ArrowRight and ArrowLeft', () => {
  assert.equal(nextListTarget(rows, 1, controls, -1, 'ArrowRight'), 'logs');
  assert.equal(nextListTarget(rows, 1, controls, 0, 'ArrowRight'), 'stop');
  assert.equal(nextListTarget(rows, 1, controls, 1, 'ArrowRight'), 'remove');
  assert.equal(nextListTarget(rows, 1, controls, 2, 'ArrowRight'), 'remove');
  assert.equal(nextListTarget(rows, 1, controls, 2, 'ArrowLeft'), 'stop');
  assert.equal(nextListTarget(rows, 1, controls, 1, 'ArrowLeft'), 'logs');
  assert.equal(nextListTarget(rows, 1, controls, 0, 'ArrowLeft'), 'row-1');
  assert.equal(nextListTarget(rows, 1, controls, -1, 'ArrowLeft'), 'row-1');
  assert.equal(nextListTarget(rows, 1, [], -1, 'ArrowRight'), 'row-1');
});

test('handles j and k only on a row when vimKeys is enabled, and ignores other keys', () => {
  assert.equal(nextListTarget(rows, 0, controls, -1, 'j', false), undefined);
  assert.equal(nextListTarget(rows, 0, controls, -1, 'j', true), 'row-1');
  assert.equal(nextListTarget(rows, 1, controls, -1, 'k', true), 'row-0');
  assert.equal(nextListTarget(rows, 0, controls, 0, 'j', true), undefined);
  assert.equal(nextListTarget(rows, 0, controls, -1, 'Enter', true), undefined);
  assert.equal(nextListTarget(rows, 0, controls, -1, 'Tab', true), undefined);
});

test('falls back to the same row, then its next or previous neighbour when a control or row vanishes', () => {
  const r0 = { key: 'a' };
  const r1 = { key: 'b' };
  const r2 = { key: 'c' };
  const keyOf = (row: { key: string }) => row.key;
  // Control went away inside the same row (same reference or same key): stays on that row.
  assert.equal(fallbackListRow([r0, r1, r2], r1, 'b', keyOf, 1), r1);
  const r1Remounted = { key: 'b' };
  assert.equal(fallbackListRow([r0, r1Remounted, r2], r1, 'b', keyOf, 1), r1Remounted);
  // Middle row removed: moves to the next neighbour at the same index.
  assert.equal(fallbackListRow([r0, r2], r1, 'b', keyOf, 1), r2);
  // Last row removed: moves to the previous neighbour.
  assert.equal(fallbackListRow([r0, r1], r2, 'c', keyOf, 2), r1);
  // Rows without keys (empty string) still match by reference and neighbour index, never jumping to row 0.
  const u0 = { key: '' };
  const u1 = { key: '' };
  const u2 = { key: '' };
  assert.equal(fallbackListRow([u0, u1, u2], u2, '', keyOf, 2), u2);
  assert.equal(fallbackListRow([u0, u1], u2, '', keyOf, 2), u1);
  // Empty list: undefined.
  assert.equal(fallbackListRow([], r0, 'a', keyOf, 0), undefined);
});
