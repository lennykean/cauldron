import assert from 'node:assert/strict';
import { test } from 'node:test';
import { problems } from '@cauldron/shared';
import { manifest } from '../manifest.ts';

test('the empty sidebar offers Create Environment first, only with the project engine', () => {
  const empty = manifest.contributes.viewsWelcome.filter(({ when }) => when.startsWith('cauldron.connected'));
  const run = '[Run Container from Image](command:cauldron.run)';
  assert.deepEqual(empty.map(({ view, when, contents }) => [view, when, contents]), [
    ['cauldron.containers', 'cauldron.connected && !cauldron.usesProxy', `[Create Environment](command:cauldron.newProject)\n${run}`],
    ['cauldron.containers', 'cauldron.connected && cauldron.usesProxy', run],
    ['cauldron.images', 'cauldron.connected', 'No cached images\n[Pull Image](command:cauldron.pull)'],
    ['cauldron.volumes', 'cauldron.connected', 'No volumes created'],
    ['cauldron.networks', 'cauldron.connected', 'No networks created'],
  ]);
});

test('connection problems appear only in Containers and hide the other lists', () => {
  const { views, viewsWelcome } = manifest.contributes;
  for (const { id, when } of views.cauldron) {
    assert.equal(when, id === 'cauldron.containers' ? undefined : '!cauldron.problem');
  }
  const disconnected = viewsWelcome.filter(({ view, when }) => view.startsWith('cauldron.') && !when.startsWith('cauldron.connected'));
  assert.deepEqual(disconnected.map(({ view, when }) => [view, when]), Object.keys(problems).map((name) => ['cauldron.containers', `cauldron.problem == ${name}`]));
  for (const { contents } of disconnected) assert.doesNotMatch(contents, /command:cauldron\.(newProject|run|pull)\b/);
});
