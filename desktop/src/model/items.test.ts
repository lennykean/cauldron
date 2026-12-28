import type { ContainerSummary, Ending, Environment, Run } from '@cauldron/api-client';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { arrange, groupsOf, purposeOf, statusOfItem } from './items.ts';
import { doingOf } from './making.ts';

const container = (name: string, labels: Record<string, string>) => ({ Id: name, Names: [`/${name}`], State: 'running', Labels: labels }) as unknown as ContainerSummary;
const service = (project: string, name: string) => container(`${project}-${name}-1`, { 'cauldron.project': 'shop', 'com.docker.compose.project': project, 'com.docker.compose.service': name, 'com.docker.compose.container-number': '1' });

test('a project has all containers that somebody has started in it', () => {
  const dev = container('shop-dev', { 'cauldron.environment': 'shop', 'cauldron.project': 'shop' });
  const plans = [{ name: 'shop-dev', isEnvironment: true, container: 'shop-dev', state: 'running' }, { name: 'db', service: 'db', isEnvironment: false, container: null, state: 'waiting' }];
  const environment = { name: 'shop', project: 'shop', container: 'shop-dev', containers: plans } as unknown as Environment;
  const all = [dev, service('one', 'db'), service('shop', 'db'), service('two', 'db'), container('by-hand', { 'cauldron.project': 'shop' }), container('else', {})];
  const { projects, others } = arrange(all, [environment]);
  assert.deepEqual(projects.map(({ name, items }) => [name, items.map(({ name, group, container }) => `${group ? `${group}/` : ''}${name}: ${container?.Id}`)]), [
    ['shop', ['shop-dev: shop-dev', 'db: shop-db-1', 'by-hand: by-hand', 'one/db: one-db-1', 'two/db: two-db-1']],
  ]);
  const { own, groups } = groupsOf(projects[0]!.items);
  assert.deepEqual([own.length, ...groups.map(({ name, items }) => `${name} ${items.length}`)], [3, 'one 1', 'two 1']);
  assert.deepEqual(others.map(({ name }) => name), ['else']);
});

test('what somebody runs without a project keeps its row from the click to its last word', () => {
  const run = { row: { name: 'db', container: null, state: { step: 'pull' } }, settings: { Image: 'moon/db' } } as unknown as Run;
  const ids = (containers: ContainerSummary[], runs: Run[], endings: Ending[] = []) => arrange(containers, [], { runs, endings }).others.map(({ id }) => id);
  const made = { Id: 'c1', Names: ['/db'], Image: 'moon/db', State: 'created', Labels: {} } as unknown as ContainerSummary;
  assert.deepEqual(ids([], [run]), ['/db']);
  assert.deepEqual(ids([made], [run]), ['/db'], 'its container is not a second row');
  assert.deepEqual(ids([{ ...made, State: 'running' }], []), ['/db']);

  // It asks for what its log has named, but only as long as it is stopped.
  const ending: Ending = { container: 'c1', finishedAt: '2026-01-01T00:00:00Z', names: ['DB_PASSWORD'], lines: ['DB_PASSWORD is not set'] };
  const [asks] = arrange([{ ...made, State: 'exited' }], [], { runs: [], endings: [ending] }).others;
  assert.equal(asks!.ending, ending);
  const [runs] = arrange([{ ...made, State: 'running' }], [], { runs: [], endings: [ending] }).others;
  assert.equal(runs!.ending, undefined);
});

test('what a command in a terminal downloads has a row, and what the page downloads has its own already', () => {
  const pulls = [
    { image: 'nginx:latest', by: 'cauldron-terminal', done: 40e6, total: 70e6 },
    { image: 'nginx:latest', by: 'shop-dev', done: 0, total: 0 },
    { image: 'redis:latest', by: null, done: 1, total: 2 },
    { image: 'mongo:latest', by: 'gone', done: 0, total: 0 },
  ];
  const { others } = arrange([container('cauldron-terminal', {})], [], undefined, pulls);
  const rows = others.filter(({ pulledBy }) => pulledBy !== undefined);
  assert.deepEqual(rows.map((item) => [item.name, purposeOf(item).text, doingOf(item.plan!), statusOfItem(item)]), [
    ['nginx:latest', 'pulled by cauldron-terminal', 'downloading, 40 of 70 MB', 'starting'],
    ['mongo:latest', '', 'downloading', 'starting'],
  ]);
});
