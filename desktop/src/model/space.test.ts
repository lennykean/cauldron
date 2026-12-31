import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ContainerSummary, Environment, KeptThing } from '@cauldron/api-client';
import type { Item, Project } from './items.ts';
import { freedBy, hasText, isTickedAtFirst, sortKept, spaceWarning } from './space.ts';

const NOW = Date.UTC(2026, 11, 20);
const DAY = 24 * 60 * 60 * 1000;

test('zero writable bytes identify a disk limit, browser quota or full computer disk', () => {
  const full = { configured: true, size: 10e9, used: 10e9, free: 0, isDiskFull: false };
  assert.equal(spaceWarning({ ...full, most: 20e9 }), 'The disk limit prevents saving changes.');
  assert.equal(spaceWarning({ ...full, configured: false, most: 10e9 }), 'The browser quota prevents saving changes.');
  assert.equal(spaceWarning({ ...full, size: 60e9, most: 10e9 }), 'The browser quota prevents saving changes.');
  assert.equal(spaceWarning({ ...full, configured: false, most: null }), 'No space remains to save changes.');
  assert.equal(spaceWarning({ ...full, isDiskFull: true }), 'Changes can’t be saved while the disk is full.');
});

test('the warning clears when writable space recovers', () => {
  for (const configured of [false, true]) {
    const withRoom = (free: number) => spaceWarning({ configured, size: 10e9 + free, used: 10e9, free });
    assert.equal(withRoom(500_000), 'Changes may fail to save.');
    assert.equal(withRoom(100e6), 'Low disk space');
    assert.equal(withRoom(10e9), undefined);
  }
});

const thing = (kind: KeptThing['kind'], id: string, more: Partial<KeptThing> = {}): KeptThing => ({ kind, id, names: id ? [id] : [], project: null, size: 0, layers: [], neededBy: [], isBusy: false, lastUsed: NOW - 20 * DAY, lastUser: null, returns: 'never', isOurs: false, ...more });
const image = (id: string, layers: string[], more: Partial<KeptThing> = {}) => thing('image', id, { layers, returns: 'pull', ...more });
const item = (Id: string, project?: string): Item => ({ id: Id, name: Id, project, container: { Id, Names: [`/${Id}`] } as unknown as ContainerSummary });
const project = (name: string, containers: string[], volume: string | null): Project => ({ name, environment: { name, volume } as Environment, items: containers.map((id) => item(id, name)) });

const layers = ['base', 'node', 'web', 'old'].map((digest, i) => ({ digest, size: [100, 50, 7, 3][i]! }));
const kept = {
  layers,
  things: [
    thing('container', 'web', { project: 'todo', size: 2, isBusy: true }),
    thing('container', 'stopped', { size: 1 }),
    thing('volume', 'files', { size: 30, project: 'todo' }),
    thing('volume', 'data', { size: 20, neededBy: ['web'] }),
    thing('volume', 'a'.repeat(64), { size: 40, lastUser: { container: 'db', image: 'mysql:9', project: null } }),
    image('web:latest', ['base', 'node', 'web'], { returns: 'build', neededBy: ['web', 'stopped'] }),
    image('node:24', ['base', 'node', 'old']),
    image('cauldron/tools:latest', ['base'], { isOurs: true }),
    thing('build', 'step1', { layers: ['base'], returns: 'build', project: 'todo', size: 4 }),
    thing('build', 'step2', { layers: ['old'], returns: 'build', project: 'todo', lastUsed: NOW - DAY }),
    thing('programs', '', { size: 9, returns: 'byItself', isOurs: true }),
    thing('home', '', { size: 5 }),
  ],
  total: 300,
};
const space = sortKept({ kept, projects: [project('todo', ['web'], 'files')], others: [item('stopped')] });
const find = (id: string) => [...space.back, ...space.only, ...space.used].find((row) => row.id === id)!;

test('everything is in one group, and counts once', () => {
  assert.deepEqual(space.back.map(({ id }) => id), ['programs:', 'build:todo', 'image:node:24']);
  assert.deepEqual(space.only.map(({ id }) => id), [`volume:${'a'.repeat(64)}`, 'container:stopped']);
  assert.deepEqual(space.used.map(({ id }) => id), ['project:todo', 'own']);
  assert.equal(space.size, 271);
});

test('what is on the disk adds up to the same', () => {
  assert.deepEqual(space.shares.map(({ id, size }) => [id, size]), [['image', 160], ['volume', 90], ['container', 3], ['build', 4], ['own', 5], ['programs', 9]]);
  // The buttons lead to rows.
  const all = [...space.back, ...space.only, ...space.used];
  for (const { find } of space.shares) assert.ok(all.some((row) => hasText(row, find)), find);
});

test('the disk counts measured usage, including unlisted bytes that cannot be selected', () => {
  const kept = { used: 43.9e6, total: 2.1e9, layers: [], things: [image('small', [], { size: 43.4e6 })] };
  const measured = sortKept({ kept, projects: [], others: [] });
  assert.equal(measured.size, 43.9e6);
  assert.ok(measured.hasBreakdown);
  assert.equal(measured.other, 500_000);
  assert.equal(measured.shares.reduce((sum, share) => sum + share.size, measured.other), measured.size);
  assert.deepEqual(measured.back.map(({ id }) => id), ['image:small']);
  assert.equal(freedBy(kept, [...measured.back, ...measured.only]), 43.4e6);
});

test('unknown row sizes qualify only an unmeasured total', () => {
  const things = [image('small', [], { size: 24 }), thing('volume', 'new', { size: null })];
  const count = (used: number | null) => sortKept({ kept: { total: 999, used, things, layers: [] }, projects: [], others: [] });
  const measured = count(100);
  assert.equal(measured.size, 100);
  assert.equal(measured.isCounting, false);
  assert.equal(measured.only[0]!.isCounting, true);
  const legacy = count(null);
  assert.equal(legacy.size, 24);
  assert.equal(legacy.other, 0);
  assert.ok(legacy.hasBreakdown);
  assert.equal(legacy.isCounting, true);
  // Even if the rows exceed the measurement, no negative share is possible.
  assert.equal(count(0).size, 0);
  assert.equal(count(0).other, 0);
  assert.equal(count(10).hasBreakdown, false);
  assert.equal(count(10).size, 10);
});

test('a layer counts once, and for whoever uses it now', () => {
  assert.equal(find('project:todo').size, 2 + 30 + 20 + 157);
  assert.equal(find('image:node:24').size, 3);
  assert.equal(find('build:todo').size, 4);
});

test('what is free again is only what nothing else has', () => {
  assert.equal(freedBy(kept, [find('image:node:24')]), 0);
  assert.equal(freedBy(kept, [find('image:node:24'), find('build:todo')]), 3 + 4);
});

test('a project says what it consists of', () => {
  const { parts } = space.used[0]!;
  assert.deepEqual(parts.map(({ name, about, size }) => [name, about, size]), [
    ['Environment files', '', 30],
    ['data', 'web', 20],
    ['web:latest', 'built', 157],
    ['web', 'changed files', 2],
  ]);
});

test('a stopped container goes with what only it needs', () => {
  const alone = sortKept({ kept: { total: null, layers, things: [thing('container', 'old'), image('nginx', ['old'], { neededBy: ['old'] })] }, projects: [], others: [item('old')] });
  assert.deepEqual([alone.only.length, alone.back.length], [0, 0]);
  assert.deepEqual(alone.used.map(({ name, about, size }) => [name, about, size]), [['old', 'nginx', 3]]);
});

test('an image that two projects use counts in one of them', () => {
  const things = [thing('container', 'a'), thing('container', 'b'), image('redis', ['node'], { neededBy: ['a', 'b'] })];
  const { used } = sortKept({ kept: { total: null, layers, things }, projects: [project('one', ['a'], null), project('two', ['b'], null)], others: [] });
  assert.deepEqual(used.map(({ name, size, parts }) => [name, size, parts[0]!.about, parts[0]!.size]), [
    ['one', 50, 'shared with two', 50],
    ['two', 0, 'shared with one', null],
  ]);
});

test('ticked is what comes back and what nobody has used for a week', () => {
  assert.deepEqual(space.back.map((row) => isTickedAtFirst(row, NOW)), [false, false, true]);
  assert.ok(space.only.every((row) => !isTickedAtFirst(row, NOW)));
  assert.ok(isTickedAtFirst({ ...find('image:node:24'), lastUsed: null }, NOW));
});

test('the filter finds names, kinds, and what is inside', () => {
  assert.ok(hasText(find('project:todo'), 'WEB:lat') && hasText(find('image:node:24'), 'pull') && !hasText(find('image:node:24'), 'mysql'));
  assert.equal(find(`volume:${'a'.repeat(64)}`).name, 'aaaaaaaaaaaa');
  assert.equal(find(`volume:${'a'.repeat(64)}`).about, 'db · mysql:9');
});

test('a cache of a project comes back by itself, also while the project runs', () => {
  const cache = (id: string, more: Partial<KeptThing>) => thing('volume', id, { returns: 'byItself', isCache: true, project: 'todo', neededBy: ['web'], ...more });
  const things = [...kept.things, cache('todo_dev.cache', { size: 70e6 }), cache('empty_dev.cache', { size: 3e6 })];
  const { back, used } = sortKept({ kept: { ...kept, things }, projects: [project('todo', ['web'], 'files')], others: [item('stopped')] });
  const row = back.find(({ id }) => id === 'volume:todo_dev.cache')!;
  assert.deepEqual([row.name, row.size, row.returns, row.lastUsed], ['todo cache', 70e6, 'byItself', 'now']);
  // It is used right now, so nobody loses it without a click on it.
  assert.equal(isTickedAtFirst(row, NOW), false);
  // What is left of an empty one cannot be freed.
  assert.equal(used.find(({ id }) => id === 'project:todo')!.size, find('project:todo').size + 3e6);
  assert.ok(!back.some(({ id }) => id === 'volume:empty_dev.cache'));
});

test('a cache without a project stands under what comes back, before, during and after a removal', () => {
  const cache = (id: string, more: Partial<KeptThing> = {}) =>
    thing('volume', id, { returns: 'byItself', isCache: true, size: 12e6, ...more });
  const before = { ...kept, things: [...kept.things, cache('shared-tools'), cache('small-cache', { size: 55, lastUsed: NOW - DAY })] };
  const sorted = sortKept({ kept: before, projects: [project('todo', ['web'], 'files')], others: [item('stopped')] });
  const shared = sorted.back.find(({ id }) => id === 'volume:shared-tools')!;
  const small = sorted.back.find(({ id }) => id === 'volume:small-cache')!;
  assert.deepEqual([shared.name, shared.about, shared.size, shared.returns], ['shared-tools', '', 12e6, 'byItself']);
  assert.deepEqual([small.name, small.size, small.returns], ['small-cache', 55, 'byItself']);
  assert.equal(isTickedAtFirst(shared, NOW), true);
  assert.equal(isTickedAtFirst(small, NOW), false);
  assert.ok(!sorted.only.some(({ id }) => id === 'volume:shared-tools' || id === 'volume:small-cache'));
  assert.deepEqual(sorted.used, space.used);
  assert.equal(freedBy(before, [shared]), 12e6);
  // While removal is in progress, the same kept snapshot keeps the cache in back and never moves it to only.
  const during = sortKept({ kept: before, projects: [project('todo', ['web'], 'files')], others: [item('stopped')] });
  assert.ok(during.back.some(({ id }) => id === 'volume:shared-tools'));
  assert.ok(!during.only.some(({ id }) => id === 'volume:shared-tools'));
  // After removal the volume is gone from kept and from every group.
  const after = sortKept({ kept, projects: [project('todo', ['web'], 'files')], others: [item('stopped')] });
  assert.ok(![...after.back, ...after.only, ...after.used].some(({ id }) => id === 'volume:shared-tools'));
});
