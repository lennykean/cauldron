import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ContainerSummary } from '@cauldron/api-client';
import { answersOf, aroundOf, linesOf, losesSomething, NOTHING_UNSAVED, notSaved, titleOf, type Ending } from '../src/ending.ts';

const quiet: Ending = { act: 'stop', name: 'shop-dev', inside: [], place: { name: 'shop', isEnvironment: true }, unsaved: { windows: 1, silent: 0, files: [] } };
const agent = { container: '1', kind: 'agent', what: 'Claude Code', doing: 'add the discount' } as const;
const watcher = { container: '1', kind: 'program', what: 'npm test -- --watch' } as const;
const busy: Ending = { ...quiet, inside: [agent, watcher], unsaved: { windows: 2, silent: 1, files: ['/workspaces/shop/src/Cart.tsx'] } };
/** Each line in one text. */
const texts = (ending: Ending) => Object.fromEntries(linesOf(ending).map(({ title, parts }) => [title, parts.map(({ strong, text }) => [strong, text].filter(Boolean).join(': ')).join(' | ')]));

test('nobody is asked if nothing ends and everything is saved', () => {
  assert.equal(losesSomething(quiet), false);
  assert.ok(losesSomething(busy));
  assert.ok(losesSomething({ ...quiet, unsaved: { windows: 1, silent: 1, files: [] } }), 'nobody knows');
  // The tabs stay, with their text.
  assert.equal(losesSomething({ ...quiet, act: 'restart', unsaved: busy.unsaved }), false);
  assert.ok(losesSomething({ ...quiet, act: 'restart', inside: [watcher] }));
});

test('a stop says what ends and what is not saved, and nothing else', () => {
  assert.equal(titleOf(busy), 'Stop shop-dev');
  assert.deepEqual(texts(busy), { Running: 'Claude Code: add the discount | npm test -- --watch', Unsaved: 'src/Cart.tsx | one window not responding' });
  assert.deepEqual(answersOf(busy).map(({ text }) => text), ['Save and Stop', 'Stop Without Saving']);
});

test('a restart is about programs only', () => {
  assert.deepEqual(texts({ ...busy, act: 'restart' }), { Running: 'Claude Code: add the discount | npm test -- --watch' });
  assert.deepEqual(answersOf({ ...busy, act: 'restart' }).map(({ text }) => text), ['Restart']);
  const db: Ending = { act: 'stop', name: 'db', inside: [{ container: '2', kind: 'program', what: 'vim notes' }], unsaved: NOTHING_UNSAVED };
  assert.deepEqual(texts(db), { Running: 'vim notes' });
  assert.deepEqual(answersOf(db).map(({ text }) => text), ['Stop']);
});

test('what was installed in Cauldron’s own terminal is gone after a stop', () => {
  const container = { Id: '9', Names: ['/cauldron-terminal'], State: 'running', Labels: { 'cauldron.terminal': '' } } as unknown as ContainerSummary;
  const ending: Ending = { act: 'stop', ...aroundOf(container), inside: [{ container: '9', kind: 'program', what: 'docker pull postgres:17' }], unsaved: NOTHING_UNSAVED };
  assert.deepEqual(texts(ending), { Running: 'docker pull postgres:17', Lost: 'what was installed in the terminal' });
});

test('says why nothing has stopped', () => {
  assert.equal(notSaved({ windows: 2, silent: 1, files: ['/workspaces/shop/a.ts', 'Untitled-1'] }), 'a.ts and Untitled-1 were not saved, and one window does not respond');
});

test('Remove always confirms loss of the writable layer and offers to save unsaved files', () => {
  const removal: Ending = { ...quiet, act: 'remove' };
  assert.ok(losesSomething(removal));
  assert.equal(titleOf(removal), 'Remove shop-dev');
  assert.deepEqual(answersOf(removal), [{ text: 'Remove', saves: false }]);
  const withWork: Ending = { ...busy, act: 'remove' };
  assert.deepEqual(texts(withWork), texts(busy));
  assert.deepEqual(answersOf(withWork), [{ text: 'Save and Remove', saves: true }, { text: 'Remove Without Saving', saves: false }]);
});
