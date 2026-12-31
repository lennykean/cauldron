import assert from 'node:assert/strict';
import { test } from 'node:test';
import { templateOffers, oneLine, readWish, searchTermOf, wholeRepository, type Known, type Wish } from '../src/wishes.ts';

const known: Known = {
  projects: ['shop', 'blog', 'redis-demo'],
  templates: [
    { id: 'react-node', title: 'React and Node.js', text: 'A front end and an API.', images: ['node:24-slim'] },
    { id: 'python', title: 'Python and FastAPI', text: 'An API.', images: ['python:3.13-slim'] },
  ],
  images: ['acme/tools:dev', 'nginx:alpine'],
};

/** What the field shows, one line for each suggestion. */
const lines = (text: string) => readWish(text, known).suggestions.map(({ title }) => title);
const first = (text: string): Wish | undefined => readWish(text, known).suggestions[0]?.wish;

test('the built-in terminal is an image with or without a tag', () => {
  for (const image of ['cauldron/terminal', 'cauldron/terminal:latest']) {
    assert.deepEqual(first(image), { does: 'run', image });
    assert.deepEqual(readWish(image, known).suggestions.at(-1)?.wish, { does: 'create', from: { image }, runs: true });
  }
});

test('only external templates need a download when the site cannot pull', () => {
  const templates = [{ id: 'terminal', title: 'Linux (built in)', text: 'No download.', images: ['cauldron/terminal:latest'] }, ...known.templates];
  assert.deepEqual(templateOffers(templates, false).map(({ text }) => text), ['No download.', 'Needs a download', 'Needs a download']);
  assert.deepEqual(templateOffers(templates, true), templates);
  assert.deepEqual(templateOffers(templates), templates);
});

test('a repository can be cloned, however somebody writes its address', () => {
  const shop = ['Clone github.com/acme/shop', 'Run github.com/acme/shop…', 'Clone without Running'];
  for (const text of ['github.com/acme/shop', 'https://github.com/acme/shop', 'https://github.com/acme/shop.git', ' <https://www.github.com/acme/shop/> ', 'git@github.com:acme/shop.git', 'ssh://git@github.com/acme/shop', 'https://github.com/acme/shop?tab=readme-ov-file#start']) {
    assert.deepEqual(lines(text), shop, text);
  }
  assert.deepEqual(first('github.com/acme/shop'), { does: 'create', from: { git: 'github.com/acme/shop' }, runs: true });
  const [, look, files] = readWish('github.com/acme/shop', known).suggestions;
  assert.deepEqual(look!.wish, { does: 'look', from: { git: 'github.com/acme/shop' } });
  assert.deepEqual(files!.wish, { does: 'create', from: { git: 'github.com/acme/shop' }, runs: false });
  assert.equal(lines('https://gitlab.com/group/part/app')[0], 'Clone gitlab.com/group/part/app');
  assert.equal(lines('http://localhost:3000/ada/blog')[0], 'Clone localhost:3000/ada/blog');
});

test('a link to a Compose file runs that', () => {
  assert.deepEqual(lines('https://github.com/acme/shop/blob/main/compose.yaml'), ['Run compose.yaml of acme/shop…', 'Clone github.com/acme/shop, branch main']);
  assert.deepEqual(first('https://github.com/acme/shop/blob/main/compose.yaml'), { does: 'look', from: { git: 'https://github.com/acme/shop', branch: 'main' } });
  assert.deepEqual(first('https://raw.githubusercontent.com/acme/shop/refs/heads/main/deploy/docker-compose.prod.yml'), {
    does: 'look', from: { git: 'https://github.com/acme/shop', branch: 'main', path: 'deploy' }, configuration: 'docker-compose.prod.yml',
  });
  assert.deepEqual(first('github.com/acme/shop/blob/v2/.cauldron'), { does: 'look', from: { git: 'https://github.com/acme/shop', branch: 'v2' } });
  assert.equal(lines('https://github.com/acme/shop/blob/main/values.yaml')[0], 'Clone github.com/acme/shop, branch main');
});

test('a link to a part of a repository says which part', () => {
  assert.equal(lines('https://github.com/acme/shop/tree/fix/login')[0], 'Clone github.com/acme/shop, branch fix/login');
  assert.equal(lines('https://github.com/acme/shop/blob/main/src/app.ts')[0], 'Clone github.com/acme/shop, branch main');
  assert.equal(lines('https://github.com/acme/shop/pull/12/files')[0], 'Clone github.com/acme/shop, pull request 12');
  assert.equal(lines('https://gitlab.com/group/app/-/merge_requests/7')[0], 'Clone gitlab.com/group/app, merge request 7');
});

test('commands work as people copy them', () => {
  assert.equal(lines('git clone https://github.com/acme/shop.git && cd shop')[0], 'Clone github.com/acme/shop');
  assert.equal(lines('$ git clone --depth 1 -b next git@github.com:acme/shop.git my-shop')[0], 'Clone github.com/acme/shop, branch next');
  assert.deepEqual(first('git clone -b next https://github.com/acme/shop'), { does: 'create', from: { git: 'https://github.com/acme/shop', branch: 'next' }, runs: true });
  assert.equal(lines('gh repo clone acme/shop')[0], 'Clone github.com/acme/shop');
  assert.deepEqual(lines('docker run -p 8080:80 nginx'), ['Run command', 'Run with Options…']);
  assert.deepEqual(first('$ docker run -p 8080:80 nginx'), { does: 'run', image: 'docker run -p 8080:80 nginx' });
  assert.deepEqual(first('sudo docker compose up -d'), { does: 'type', command: 'docker compose up -d' });
  assert.deepEqual(lines('git clone "https://github.com'), []);
  // The quote at the end belongs to the command, and those around everything do not.
  assert.deepEqual(first(`docker run alpine sh -c 'echo x; exit 3'`), { does: 'run', image: `docker run alpine sh -c 'echo x; exit 3'` });
  assert.deepEqual(first('`docker run alpine sh -c "exit 3"`'), { does: 'run', image: 'docker run alpine sh -c "exit 3"' });
  assert.equal(oneLine('docker run -d \\\n  -p 8080:80 \\\r\n  nginx\n'), 'docker run -d -p 8080:80 nginx');
});

test('an image runs, and at the end it can be a place to work in', () => {
  assert.deepEqual(lines('postgres:17'), ['Run postgres:17', 'Run postgres:17 with Options…', 'Create Environment with postgres:17']);
  assert.deepEqual(first('ghcr.io/acme/shop:1.2'), { does: 'run', image: 'ghcr.io/acme/shop:1.2' });
  assert.deepEqual(first('localhost:5000/shop'), { does: 'run', image: 'localhost:5000/shop' });
  assert.deepEqual(first('https://hub.docker.com/_/postgres'), { does: 'run', image: 'postgres' });
  assert.deepEqual(first('https://hub.docker.com/r/grafana/grafana/tags'), { does: 'run', image: 'grafana/grafana' });
  assert.deepEqual(first('acme/shop:dev'), { does: 'run', image: 'acme/shop:dev' });
});

test('if it can be several things, the most likely one is first', () => {
  assert.deepEqual(lines('acme/shop'), ['Clone github.com/acme/shop', 'Run github.com/acme/shop…', 'Clone without Running', 'Run acme/shop']);
  // This one is there already, and that one is famous.
  assert.equal(lines('acme/tools')[0], 'Run acme/tools');
  assert.deepEqual(lines('grafana/grafana').map((line) => line.split(' ')[0]), ['Run', 'Run', 'Clone', 'Run', 'Clone']);
  assert.deepEqual(lines('redis'), ['Run redis', 'Run redis with Options…', 'Search Docker Hub for redis…', 'Open redis-demo', 'Create Environment with redis']);
  assert.deepEqual(lines('shop'), ['Open shop', 'Run shop', 'Run shop with Options…', 'Search Docker Hub for shop…', 'Create Environment with shop']);
  assert.deepEqual(lines('python'), ['Run python', 'Run python with Options…', 'Search Docker Hub for python…', 'Create Environment with Python and FastAPI', 'Create Environment with python']);
});

test('names show up while somebody types them', () => {
  assert.equal(lines('bl')[0], 'Open blog');
  assert.equal(lines('react')[0], 'Create Environment with React and Node.js');
  assert.equal(lines('react node.js')[0], 'Create Environment with React and Node.js');
  assert.deepEqual(lines('postg').slice(0, 1), ['Run postgres']);
});

test('any other word can be an image, and only then the name of something new', () => {
  assert.deepEqual(lines('reading-list'), ['Run reading-list', 'Run reading-list with Options…', 'Search Docker Hub for reading-list…', 'Create Environment reading-list with React and Node.js', 'Create Environment reading-list with Python and FastAPI', 'Create Environment with reading-list']);
  assert.deepEqual(lines('Reading List'), ['Search Docker Hub for Reading List…', 'Create Environment reading-list with React and Node.js', 'Create Environment reading-list with Python and FastAPI']);
  assert.deepEqual(first('uptime kuma'), { does: 'search', image: 'uptime kuma' });
  assert.deepEqual(lines('grafana'), ['Run grafana/grafana', 'Search Docker Hub for grafana…']);
});

test('no typing mistake makes a project', () => {
  for (const text of ['ngnixx', 'uptime kuma', 'uptime-kumagrafana', 'Postgress 17', 'my_app', 'x1']) assert.notEqual(first(text)?.does, 'create', text);
});

test('a link to a branch belongs to a repository', () => {
  assert.equal(wholeRepository('https://github.com/acme/shop/tree/next'), 'https://github.com/acme/shop');
  assert.equal(wholeRepository('gitlab.com/acme/tools/shop/-/tree/next'), 'gitlab.com/acme/tools/shop');
  for (const address of ['acme/shop', 'git@github.com:acme/shop.git', 'https://git.example.org/shop']) assert.equal(wholeRepository(address), address);
});

test('a path leads to the question for the folder', () => {
  for (const path of ['/Users/ada/git/shop', '~/git/shop', 'file:///Users/ada/shop/', 'C:\\git\\shop']) {
    assert.deepEqual(first(path), { does: 'chooseFolder' }, path);
    assert.equal(lines(path)[0], 'Choose shop…', path);
  }
});

test('says what is missing if nothing fits', () => {
  assert.deepEqual(readWish('', known), { suggestions: [] });
  assert.deepEqual(readWish('https://github.com/acme/shop/tree/%', known), { suggestions: [], hint: 'Invalid address' });
  // Without the protocol, it looks like the address of an image.
  for (const text of ['https://github.com/acme', 'github.com/acme/']) {
    assert.deepEqual(readWish(text, known), { suggestions: [], hint: 'Add a repository name: github.com/acme/shop' });
  }
  for (const text of ['github.com', 'https://github.com/', 'gitlab.com']) assert.match(readWish(text, known).hint!, /^Add a repository name: git(hub|lab)\.com\/acme\/shop$/);
  assert.match(readWish('what is this?', known).hint!, /^Not an image, Git URL/);
});

test('the word for a search is the last part of a name', () => {
  assert.deepEqual(['redis', 'bitnami/redis:7', 'localhost:5000/team/tool', 'ghcr.io/acme/tool@sha256:abc'].map(searchTermOf), ['redis', 'redis', 'tool', 'tool']);
});
