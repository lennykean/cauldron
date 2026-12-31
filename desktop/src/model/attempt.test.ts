import type { EnvironmentEvent, EnvironmentSource } from '@cauldron/api-client';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { attemptAfter, beginAttempt, canOpen, type Attempt } from './attempt.ts';

const operation: EnvironmentEvent = { time: 0, type: 'operation', id: '3', command: 'create', project: 'shop-2' };
const files = (status: 'working' | 'done' | 'error', more: Partial<EnvironmentEvent> = {}): EnvironmentEvent => ({ time: 0, type: 'step', step: 'files', status, text: 'Cloning github.com/acme/shop', ...more }) as EnvironmentEvent;
const run = (from: EnvironmentSource, events: EnvironmentEvent[]): Attempt => events.reduce(attemptAfter, beginAttempt({ from }));
const git = { git: 'https://github.com/acme/shop.git' };

test('says what happens before wci does', () => {
  assert.equal(run({ template: 'node' }, []).text, 'Creating environment');
  assert.equal(run({ template: 'node' }, [{ type: 'end', code: 1, time: 0 }]).failure?.text, 'The environment could not be created (code 1).');
  assert.equal(run(git, []).text, 'Cloning github.com/acme/shop');
  assert.equal(run({ folder: 'shop' }, []).text, 'Copying shop');
});

test('the window of a clone opens when the server has sent something', () => {
  assert.equal(canOpen(run(git, [operation])), false);
  assert.equal(canOpen(run(git, [operation, files('working')])), false);
  assert.equal(canOpen(run(git, [operation, files('working', { current: 0, total: 100 })])), false);
  const begun = run(git, [operation, files('working', { current: 7, total: 100 })]);
  assert.deepEqual([canOpen(begun), begun.project, begun.part], [true, 'shop-2', 0.07]);
  // A small one does not have to say how far it is.
  assert.equal(canOpen(run(git, [operation, files('done')])), true);
});

test('nobody has to ask for a folder or a template', () => {
  for (const from of [{ folder: 'shop' }, { template: 'node' }]) assert.equal(canOpen(run(from, [operation])), true);
  assert.equal(canOpen(run({ folder: 'shop' }, [])), false);
});

test('a folder being copied from this page opens only after all its files have arrived', () => {
  const folder = { folder: 'shop' };
  const loading = files('working', { current: 7, total: 100 });
  assert.equal(canOpen(run(folder, [operation]), true), false);
  assert.equal(canOpen(run(folder, [operation, loading]), true), false);
  assert.equal(canOpen(run(folder, [operation, loading, files('error')]), true), false);
  assert.equal(canOpen(run(folder, [operation, loading, files('done')]), true), true);
});

test('an image has to be here first', () => {
  const step = (step: string, status: string, text = ''): EnvironmentEvent => ({ time: 0, type: 'step', step, status, text }) as EnvironmentEvent;
  const own = { name: 'node-dev', isEnvironment: true, state: 'working', text: 'downloading node:24', current: 10, total: 40 };
  const rows = { time: 0, type: 'containers', containers: [own] } as unknown as EnvironmentEvent;
  const loading = run({ image: 'node:24' }, [operation, step('image', 'working', 'Downloading node:24'), rows]);
  assert.deepEqual([canOpen(loading), loading.text, loading.part], [false, 'Downloading node:24', 0.25]);
  assert.equal(canOpen(run({ image: 'node:24' }, [operation, rows, step('image', 'done'), step('containers', 'working')])), true);
  assert.equal(run({ image: 'nod:24' }, [operation, rows, step('image', 'error', 'There is no image nod:24.')]).failure?.text, 'There is no image nod:24.');
});

test('a failure has a reason, and what fails after the files is about the containers', () => {
  const text = 'github.com does not show acme/shop without a login. It is private, or it does not exist.';
  const end = (code: number, error?: string): EnvironmentEvent => ({ time: 0, type: 'end', code, error });
  const refused = run(git, [operation, files('working'), files('error', { text, reason: 'login' }), end(1, text)]);
  assert.deepEqual([refused.failure, canOpen(refused)], [{ text, reason: 'login' }, false]);
  assert.equal(run(git, [operation, end(1, 'No space is left.')]).failure?.text, 'No space is left.');
  assert.equal(run(git, [operation, files('done'), end(1, 'api: npm ci ended with code 1')]).failure, undefined);
});
