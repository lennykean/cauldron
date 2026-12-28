import assert from 'node:assert/strict';
import { test } from 'node:test';
import { preferEdits, runRows, withRunDefaults } from './run-defaults.ts';
import { orderOf, planOf } from './run-plan.ts';
import { commandText, emptyRun, fromCommand, homeReference, problemsIn, runDraft, toRequest } from './run-options.ts';

const binding = { source: '/root/.config', target: '~/.config', readOnly: true };
const defaults = { variables: ['EDITOR'], bindings: [binding] };
const initial = () => ({ ...emptyRun('app'), ...runRows(emptyRun(), defaults) });

test('typing a longer name keeps the original suggestion even when a prefix matches', () => {
  const original = initial();
  let rows = [...original.environment, { name: '', value: '' }];
  for (const name of ['EDIT', 'EDITOR', 'EDITOR_THEME']) {
    rows = preferEdits({ environment: rows.with(-1, { name, value: '' }) }, defaults).environment!;
  }
  assert.deepEqual(rows, [...original.environment, { name: 'EDITOR_THEME', value: '' }]);
  const result = preferEdits({ ...original, environment: rows }, defaults);
  assert.deepEqual(toRequest(result).Env, ['EDITOR=' + homeReference('EDITOR'), 'EDITOR_THEME=']);
});

test('a new bind at a suggested path replaces the suggestion without losing its own options', () => {
  const original = initial();
  const replacement = { source: '/root/.local', target: binding.target, readOnly: false, home: true };
  const options = preferEdits({ ...original, volumes: [...original.volumes, replacement] }, defaults);
  assert.deepEqual(problemsIn(options), {});
  assert.deepEqual(options.volumes, [replacement]);
  const command = commandText(options);
  assert.ok(command);
  assert.deepEqual(fromCommand(command), options);
  assert.deepEqual(toRequest(options).Labels, { 'cauldron.files': JSON.stringify([{ name: replacement.source, to: replacement.target, write: true }]) });
});

test('empty values override defaults and removing the last row still means none after restore', () => {
  const original = initial();
  const edited = preferEdits({ ...original, environment: [...original.environment, { name: 'EDITOR', value: '' }] }, defaults);
  assert.deepEqual(toRequest(edited).Env, ['EDITOR=']);
  assert.deepEqual(toRequest(original).Env, ['EDITOR=' + homeReference('EDITOR')]);
  const saved = runDraft({ ...edited, volumes: [], environment: [] });
  assert.deepEqual(toRequest({ ...original, ...runRows(original, defaults, saved) }), { Image: 'app' });
});

test('two explicit rows at one path or with the same name still need correction', () => {
  const original = initial();
  const other = { ...binding, source: '/root/.local', home: true };
  const edited = preferEdits({
    ...original,
    environment: [{ name: 'EDITOR', value: 'nano' }, { name: 'EDITOR', value: 'vi' }],
    volumes: [{ ...other, source: '/root/.other' }, other],
  }, defaults);
  assert.deepEqual(problemsIn(edited), { 'volumes.1': 'Duplicate mount path', 'environment.1': 'Duplicate variable' });
});

test('quick run keeps image volumes, references and unanswered variables separate', () => {
  const plan = planOf('app', { name: 'app', config: { ExposedPorts: { '80/tcp': {} }, Volumes: { '/data': {} } } }, {
    containers: [], runs: [], volumes: [], details: new Map(), asked: { app: ['EDITOR', 'OTHER'] },
  });
  const order = orderOf(withRunDefaults(plan, defaults));
  assert.deepEqual(order.asks, ['OTHER']);
  assert.deepEqual(order.settings.Env, ['EDITOR=' + homeReference('EDITOR')]);
  assert.deepEqual(order.settings.HostConfig?.Mounts, [{ Type: 'volume', Source: 'app-data', Target: '/data' }]);
  assert.deepEqual(order.settings.Labels, { 'cauldron.files': JSON.stringify([{ name: binding.source, to: binding.target, write: false }]) });
});
