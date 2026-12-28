import type { ContainerSummary, Environment } from '@cauldron/api-client';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bestFirst, entriesOf, hasNamed, idsOf, inOrder, needsSomebody, type Entry } from './entries.ts';
import { arrange } from './items.ts';

const container = (name: string, Image: string, project?: string, State = 'running', Status = 'Up 2 hours'): ContainerSummary =>
  ({ Id: `id-${name}`, Names: [`/${name}`], Image, State, Status, Created: 0, Labels: project ? { 'com.docker.compose.project': project, 'com.docker.compose.service': name.split('-')[1]! } : {} }) as unknown as ContainerSummary;
const environment = (name: string, used: number, address?: string): Environment =>
  ({ name, project: name, container: null, volume: name, containers: [], git: address ? { address, branch: 'main' } : null, source: null, created: 0, used, operation: null }) as unknown as Environment;

const { projects, others } = arrange(
  [container('shop-web-1', 'shop-web', 'shop'), container('shop-db-1', 'postgres:17', 'shop'), container('blog-search-1', 'getmeili/meilisearch:v1.12', 'blog'), container('redis', 'redis:8')],
  [environment('shop', 20, 'https://github.com/acme/shop'), environment('blog', 30), environment('linkding', 10)],
);
const list = (text = '', opens: string[] = []) => entriesOf(projects, others, text, ({ name }) => opens.includes(name));
const ids = (text = '', opens: string[] = []) => idsOf(list(text, opens));

test('a project is one line, and its containers are below it if it is open', () => {
  assert.deepEqual(ids(), ['blog', 'linkding', 'shop', '/redis']);
  assert.deepEqual(ids('', ['shop']), ['blog', 'linkding', 'shop', 'shop/shop', 'id-shop-db-1', 'id-shop-web-1', '/redis']);
});

test('typing finds names, images and addresses', () => {
  assert.deepEqual(ids('sh'), ['shop']);
  assert.deepEqual(ids('https://github.com/acme/shop.git'), ['shop']);
  assert.deepEqual(ids('meili'), ['blog', 'id-blog-search-1']);
  assert.deepEqual(ids('red'), ['/redis']);
  assert.deepEqual(ids('nothing like this'), []);
});

test('an image that is in the list is not what somebody means who types it', () => {
  assert.equal(hasNamed(list('postgres:17'), 'postgres:17'), false);
  assert.equal(hasNamed(list('red'), 'red'), true);
  assert.equal(hasNamed(list('sho'), 'sho'), true);
  assert.equal(hasNamed(list('github.com/acme/shop'), 'github.com/acme/shop'), true);
  assert.equal(hasNamed(list('github.com/acme/shop-api'), 'github.com/acme/shop-api'), false);
});

const names = (entries: Entry[]) => entries.map(({ id }) => id);

test('the best match is the one whose name begins with what somebody has typed', () => {
  assert.deepEqual(names(list('s')), ['blog', 'shop', '/redis']);
  assert.deepEqual(names(bestFirst(list('s'), 's')), ['shop', '/redis', 'blog']);
});

test('the project of this window is first, then the last used ones, and nothing moves later', () => {
  assert.deepEqual(names(inOrder(list(), [])), ['blog', 'shop', 'linkding', '/redis']);
  const here = names(inOrder(list(), [], 'linkding'));
  assert.deepEqual(here, ['linkding', 'blog', 'shop', '/redis']);
  assert.deepEqual(names(inOrder(list(), here, 'shop')), here);
  // Whatever is new comes first.
  assert.deepEqual(names(inOrder(list(), ['linkding', 'shop'])), ['blog', '/redis', 'linkding', 'shop']);
});

test('a project with a container that has failed needs somebody', () => {
  const { projects } = arrange([container('blog-search-1', 'x', 'blog', 'exited', 'Exited (1) 2 minutes ago'), container('shop-web-1', 'x', 'shop')], []);
  assert.deepEqual(projects.map((project) => [project.name, needsSomebody(project)]), [['blog', true], ['shop', false]]);
});
