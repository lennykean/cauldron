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

test('the built-in image offers creation and running without removal', () => {
  const entries = manifest.contributes.menus['view/item/context'];
  const applies = (command: string) => entries.filter((entry) => entry.command === command).map((entry) => entry.when);
  const command = 'cauldron.createFromImage';
  const connected = 'cauldron.connected && !cauldron.usesProxy';
  assert.equal(manifest.contributes.commands.find((entry) => entry.command === command)?.enablement, connected);
  assert.equal(applies(command).length, 2);
  for (const when of applies(command)) {
    assert.ok(when.includes('builtIn'));
    assert.ok(when.endsWith(` && ${connected}`));
  }
  assert.ok(applies('cauldron.runThis').some((when) => when.includes('image')));
  assert.ok(applies('cauldron.removeImage').every((when) => when.includes('removable')));
});

test('the Containers toolbar offers environment creation first with the plus icon', () => {
  const { commands, menus } = manifest.contributes;
  const toolbar = menus['view/title']
    .filter(({ when, group }) => when.startsWith('view == cauldron.containers ') && group.startsWith('navigation@'))
    .sort((a, b) => a.group.localeCompare(b.group));
  assert.deepEqual(toolbar.slice(0, 2).map(({ command }) => [command, commands.find(item => item.command === command)?.icon]), [
    ['cauldron.newProject', '$(add)'],
    ['cauldron.run', '$(play)'],
  ]);
  assert.equal(toolbar[0]!.when, 'view == cauldron.containers && cauldron.connected && !cauldron.usesProxy');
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
