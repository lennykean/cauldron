import type { ContainerSummary, Environment, EnvironmentContainer, EnvironmentEvent } from '@cauldron/api-client';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { arrange, type Project } from './items.ts';
import { stateOfProject } from './making.ts';
import { aboutOf, beganOf, fileOfGroup, hasLine, headlineOf, offWords, originOf, placeOf, serverOf, troubleOf, wholeOriginOf } from './project-page.ts';
import { afterEvent, beginSetup, type Setup } from './setup.ts';

const running = { id: '1', command: 'create', project: 'shop', started: 1000, ended: null, code: null, error: null };
const ended = (more = {}) => ({ ...running, ended: 9000, code: 0, ...more });
const web: EnvironmentContainer = { name: 'web', service: 'web', isEnvironment: false, image: null, dockerfile: 'web/Dockerfile', unusedDockerfile: null, container: null, state: 'working', text: 'step 1 of 5', since: 0 };
const shop = (more: Partial<Environment> = {}): Project =>
  arrange([], [{ name: 'shop', project: 'shop', container: null, volume: 'shop', containers: [web], git: { address: 'https://github.com/acme/shop.git', branch: 'main' }, source: { git: 'acme/shop' }, configuration: 'compose.yaml', created: 0, used: 1000, took: null, operation: running, ...more } as unknown as Environment]).projects[0]!;
const after = (...events: object[]): Setup => (events as EnvironmentEvent[]).reduce(afterEvent, beginSetup(running));
const files = (status: string, time: number, more = {}) => ({ type: 'step', step: 'files', status, text: 'Cloning github.com/acme/shop', time, ...more });
const cloned = after(files('working', 1000), files('done', 2900));

test('an address is the same in all its forms', () => {
  for (const address of ['https://github.com/acme/shop.git', 'git@github.com/acme/shop', 'ssh://git@github.com/acme/shop/']) assert.equal(placeOf(address), 'github.com/acme/shop');
  assert.deepEqual(['acme/shop', 'https://gitlab.com/a/b', 'git@code.example.org:a/b.git'].map(serverOf), ['github.com', 'gitlab.com', 'code.example.org']);
});

test('says where the files come from', () => {
  const from = (source: Environment['source'], branch?: string) => originOf({ source, git: branch ? { address: null, branch } : null });
  assert.equal(originOf(shop().environment!), 'acme/shop · main');
  assert.equal(wholeOriginOf(shop().environment!), 'github.com/acme/shop, branch main');
  assert.deepEqual(['acme/shop', 'http://localhost:5000/ada/blog', 'https://gitlab.com/a/b/c'].map((git) => from({ git })), ['acme/shop', 'ada/blog', 'a/b/c']);
  assert.equal(from({ folder: 'shop' }, 'fix-nav'), 'Copy of shop · fix-nav');
  assert.equal(from({ template: 'python-node' }), 'Python and Node.js template');
  assert.equal(from({ image: 'python:3.13' }), 'python:3.13');
});

test('a project that only runs is its file and its containers, and has none to work in', () => {
  const blog = shop({ runsOnly: true, source: { folder: 'blog' } });
  assert.deepEqual([aboutOf(blog), blog.items.map(({ name }) => name)], ['compose.yaml, 1 container', ['web']]);
  assert.equal(aboutOf(shop({ runsOnly: true, containers: [], configuration: null })), 'compose.yaml');
  assert.equal(aboutOf(shop()), 'acme/shop · main');
  // A single file has no folder with a name.
  const origin = (folder: string) => headlineOf(shop({ runsOnly: true, git: null, source: { folder } }), undefined).origin;
  assert.deepEqual([origin('compose.yaml'), origin('blog')], ['', 'Copy of blog']);
});

test('the line below the name has one thing that is worth knowing now', () => {
  const line = (project: Project, setup?: Setup) => headlineOf(project, setup).more;
  assert.equal(line(shop(), cloned), '');
  assert.equal(line(shop({ operation: ended(), used: null, containers: [{ ...web, state: 'stopped' }] }), cloned), 'Never started');
  // Something has failed, and its row says what.
  assert.equal(line(shop({ operation: ended({ code: 1 }), containers: [{ ...web, state: 'failed' }] }), cloned), '');
});

test('says why nobody can work in it', () => {
  const since = new Date().setHours(0, 0, 1, 0);
  const at = 'Off since 00:00:01';
  assert.equal(offWords({ why: 'stopped', since }), at);
  assert.equal(offWords({ why: 'stopped', since, from: 'shop-dev' }), `${at}, by a command in shop-dev`);
  assert.equal(offWords({ why: 'ended', since, exitCode: 1 }), `${at}, main program ended with code 1`);
  assert.equal(offWords({ why: 'ended', since, exitCode: 0 }), `${at}, main program ended`);
  assert.equal(offWords({ why: 'engine', since, error: 'stays off, because Cauldron broke' }), `${at}: stays off, because Cauldron broke`);
  // The row of the container says it, and has the button that repairs it.
  const error = 'The volume shop is damaged and cannot be opened. This repairs it with what can still be read: docker volume create --opt rescue=shop shop';
  assert.equal(headlineOf(shop({ operation: null, off: { why: 'stopped', since, error } }), undefined).more, at);
  assert.match(headlineOf(shop({ operation: null, off: { why: 'removed', since: null } }), undefined).more, /^Container removed, files kept$/);
});

test('only what nobody else says is a trouble of the whole project', () => {
  const failed = ended({ code: 1, error: 'There is no branch x in github.com/acme/shop.' });
  const branch = after(files('working', 1000), files('error', 1500, { reason: 'branch' }));
  assert.deepEqual(troubleOf(shop({ operation: failed, volume: null, containers: [] }), branch), { text: failed.error, reason: 'branch', lines: [] });
  assert.equal(troubleOf(shop({ operation: failed, containers: [{ ...web, state: 'failed' }] }), cloned), undefined);
  assert.equal(troubleOf(shop({ operation: failed, containers: [{ ...web, state: 'running', kept: 'Bind for 0.0.0.0:80 failed: port is already allocated' }] }), cloned), undefined);
  assert.equal(troubleOf(shop(), cloned), undefined);
  // The container runs, so nothing else would show why its script has failed.
  const output = ['1', '', '2', '3', '4', '5', '6', 'npm: not found', ''];
  const runs = { ...web, state: 'running', problem: { text: 'make setup ended with code 2.', range: null, output, missing: null } } as EnvironmentContainer;
  assert.deepEqual(troubleOf(shop({ operation: failed, containers: [runs] }), cloned)?.lines, ['2', '3', '4', '5', '6', 'npm: not found']);
  // Ctrl+C is not a failure.
  assert.equal(troubleOf(shop({ operation: ended({ code: 130 }) }), cloned), undefined);
});

test('the clock of the containers begins when the files are there', () => {
  assert.equal(beganOf(shop().environment!, cloned), 2900);
  assert.equal(beganOf(shop().environment!, undefined), 1000);
});

test('the last line has a place while something is built', () => {
  const has = (project: Project) => hasLine(project.items[0]!, project);
  assert.equal(has(shop()), true);
  assert.equal(has(shop({ operation: ended(), containers: [{ ...web, state: 'running' }] })), false);
  // Everything is there already when somebody opens it again.
  assert.equal(has(shop({ operation: { ...running, command: 'open' } })), false);
  assert.equal(has(shop({ operation: { ...running, command: 'open' }, containers: [{ ...web, line: '' }] })), true);
});

test('a group has its Compose file, wherever the engine has read it', () => {
  const project = shop({ volume: 'shop', folder: '/workspaces/shop/samples', volumePath: '/samples' });
  const fileOf = (path: string) => fileOfGroup({ name: 'one', environment: undefined, items: [{ id: '1', name: 'db', project: 'shop', container: { Labels: { 'com.docker.compose.project.config_files': path } } as unknown as ContainerSummary }] }, project);
  assert.equal(fileOf('/var/lib/docker/volumes/shop/_data/samples/one/compose.yaml'), 'one/compose.yaml');
  assert.equal(fileOf('/workspaces/shop/samples/one/compose.yaml,/other.yaml'), 'one/compose.yaml');
  assert.equal(fileOf('/somewhere/else.yaml'), undefined);
});

test('says that the files are gone, and what to do', () => {
  const { more } = headlineOf(shop({ runsOnly: true, filesGone: true, volume: null, operation: null }), undefined);
  assert.match(more, /^The environment files are gone\. .* volumes stay\.$/);
  assert.deepEqual(stateOfProject(shop({ runsOnly: true, filesGone: true, volume: null, operation: null }), new Map(), 0), { text: 'files are gone', tone: 'bad' });
});
