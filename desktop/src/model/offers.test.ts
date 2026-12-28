import type { ContainerSummary } from '@cauldron/api-client';
import { readWish } from '@cauldron/shared';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { composeText } from './compose-text.ts';
import { cloneOffers, describeOffers, imageToLookAt, termToSearch, type Look } from './offers.ts';
import { emptyRun } from './run-options.ts';
import type { Around } from './run-plan.ts';

const NOTHING: Around = { containers: [], details: new Map(), runs: [], volumes: [], asked: {} };
const suggest = (text: string) => readWish(text, { projects: [], templates: [], images: [] }).suggestions;
const lines = (text: string, found?: Look) => describeOffers(suggest(text), text, found, NOTHING).map(({ title, about }) => `${title}: ${about}`);

test('Clone Repository never offers an image or a terminal command', () => {
  for (const text of ['nginx', 'docker run nginx', '/work', 'postgres:17', 'github.com/acme/shop/tree/%']) {
    assert.deepEqual(cloneOffers(text), { suggestions: [], hint: 'Invalid Git URL' });
  }
  assert.deepEqual(cloneOffers(''), { suggestions: [] });
  for (const text of ['acme/shop', 'git clone -b main https://example.org/team/shop.git']) {
    const { suggestions } = cloneOffers(text);
    assert.deepEqual(suggestions.map(({ wish }) => wish.does === 'create' && 'git' in wish.from && wish.runs), [true, false]);
    assert.deepEqual(suggestions, suggest(text).filter(({ wish }) => wish.does === 'create'));
  }
});

test('the first line says what Enter does, as soon as the registry has answered', () => {
  const web: Look = { image: 'moon/web:1', look: { name: 'moon/web:latest', config: { ExposedPorts: { '80/tcp': {} } }, isHere: false, download: 20_000_000 } };
  assert.equal(imageToLookAt(suggest('moon/web:1'), 'moon/web:1'), 'moon/web:1');
  assert.match(lines('moon/web:1', web)[0]!, /^Run moon\/web:1: localhost:8080, 20 MB download$/);
  // The answer for another image does not count.
  assert.doesNotMatch(lines('moon/web:2', web)[0]!, /download/);
});

test('only an image without a port is for working with its tools', () => {
  const tool: Look = { image: 'moon/tool:1', look: { name: 'moon/tool:latest', config: {}, isHere: true, download: 0 } };
  assert.match(lines('moon/tool:1', tool)[0]!, /: in a terminal$/);
  assert.match(lines('moon/tool:1', tool).at(-1)!, /^Create Environment with moon\/tool:1/);
  assert.ok(!lines('moon/tool:1').some((line) => line.startsWith('Create Environment with')));
});

test('a name that does not exist leads to one that does', () => {
  assert.equal(lines('postgress', { image: 'postgress', none: true })[0], 'Run postgres: Docker Hub has no postgress');
  assert.equal(lines('moon/nothing:1', { image: 'moon/nothing:1', none: true })[0], 'Search Docker Hub for nothing…: moon/nothing:1 not found, or needs a login');
  assert.ok(!lines('postgress', { image: 'postgress', none: true }).some((line) => line.startsWith('Run postgress')));
});

test('words that are no image lead to what a search finds', () => {
  const image = (name: string, star_count: number) => ({ name, description: `About ${name}`, star_count, is_official: false });
  const offers = (text: string, found?: Look) => {
    const suggestions = suggest(text);
    const term = termToSearch(suggestions, found);
    return { term, lines: describeOffers(suggestions, text, found, NOTHING, [image('moon/kuma', 400), image('nobody/kuma', 0)]).map(({ title }) => title) };
  };
  // Enter does the same before and after the answer.
  assert.deepEqual(offers('uptime kuma'), { term: 'uptime kuma', lines: ['Search Docker Hub for uptime kuma…', 'Run moon/kuma'] });
  assert.deepEqual(offers('kuma-x', { image: 'kuma-x', none: true }), { term: 'kuma-x', lines: ['Search Docker Hub for kuma-x…', 'Run moon/kuma'] });
  assert.equal(offers('kuma-x').term, undefined);
});

test('a whole command says where it answers, and what is wrong with it', () => {
  assert.equal(lines('docker run -d --name cache -p 6379:6379 redis')[0], 'Run redis as cache: localhost:6379');
  assert.match(lines('docker run --no-such-option redis')[0]!, /no-such-option/);
});

test('a create suggestion promises neither a start nor a terminal', () => {
  assert.deepEqual(lines('docker create --name saved -e COLOR=blue alpine echo hello'), ['Create saved: alpine', 'Create with Options…: ']);
});

test('the Compose file makes the same container, with the same data', () => {
  const options = {
    ...emptyRun(),
    image: 'moon/db:2',
    name: 'db',
    ports: [{ outside: '5432', inside: '5432' }],
    volumes: [{ source: 'db-data', target: '/data', readOnly: false }],
    environment: [{ name: 'SWITCH', value: 'no' }],
    restart: 'no',
  };
  assert.equal(
    composeText(options as Parameters<typeof composeText>[0]),
    ['services:', '  db:', '    image: "moon/db:2"', '    ports:', '      - "5432:5432"', '    environment:', '      SWITCH: "no"', '    volumes:', '      - "db-data:/data"', '    restart: "no"', '', 'volumes:', '  db-data:', '    name: db-data', ''].join('\n'),
  );
});

test('says before Enter that a port is taken, and offers a free one', () => {
  const web = { Id: 'web', Names: ['/web'], State: 'running', Ports: [{ PublicPort: 8080, PrivatePort: 80, Type: 'tcp' }] } as unknown as ContainerSummary;
  const command = 'docker run -d -p 8080:80 httpd';
  const [asWritten, free] = describeOffers(suggest(command), command, undefined, { ...NOTHING, containers: [web] });
  assert.deepEqual([asWritten!.title, asWritten!.about], ['Run httpd as httpd', 'port 8080 is taken by web']);
  assert.deepEqual([free!.title, free!.about, free!.wish], ['Run httpd as httpd on port 8081', 'localhost:8081', { does: 'run', image: 'docker run -d -p 8081:80 httpd' }]);
});
