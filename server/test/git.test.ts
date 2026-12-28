// The way to Git servers, with the real Git on both sides.

import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { canServe, git, startGitServer, type GitServerOptions } from './git-server.ts';
import { listen, request, start, temporaryFolder } from './helpers.ts';

const skip = canServe ? false : 'Git has no http-backend here';

async function gitServer(t: TestContext, options: Partial<GitServerOptions> = {}) {
  const server = await startGitServer({ folder: await temporaryFolder(t), ...options });
  t.after(() => server.close());
  return server;
}

test('Git can clone and push through the server', { skip }, async (t) => {
  const github = await gitServer(t);
  await github.create('acme/shop.git');
  const { port } = await start(t, { gitServers: { 'github.com': github.origin } });
  const folder = await temporaryFolder(t);
  const address = (login: string) => `http://${login}127.0.0.1:${port}/git/github.com/acme/shop.git`;
  await assert.rejects(git(folder, ['clone', address(''), 'nobody']), /could not read Username/);

  await git(folder, ['clone', address('ada:token-1@'), 'shop']);
  const shop = path.join(folder, 'shop');
  // Larger than what Git sends in one piece.
  await writeFile(path.join(shop, 'data'), crypto.getRandomValues(new Uint8Array(65536)));
  for (let i = 0; i < 40; i++) await writeFile(path.join(shop, `data-${i}`), crypto.getRandomValues(new Uint8Array(65536)));
  await git(shop, ['add', '.']);
  await git(shop, ['commit', '--quiet', '-m', 'Large']);
  await git(shop, ['push', '--quiet', 'origin', 'HEAD:main']);
  assert.equal(await github.log('acme/shop.git'), 'Large\n');
  await git(folder, ['clone', '--quiet', address('ada:token-1@'), 'again']);
  assert.equal(await git(path.join(folder, 'again'), ['log', '--format=%s']), 'Large\n');
  assert.ok(github.requests.includes('POST /acme/shop.git/git-receive-pack ada'));
});

const REFS = '/info/refs?service=git-upload-pack';

test('a page learns where a repository has moved to', async (t) => {
  const places: Record<string, string> = {
    '/old': '/new.git/info/refs?service=git-upload-pack',
    '/away': 'https://git.example.com/new.git/info/refs?service=git-upload-pack',
    '/login': '/users/sign_in',
    '/other': '/new.git/info/refs?service=git-receive-pack',
    '/plain': 'http://git.example.com/new.git/info/refs?service=git-upload-pack',
  };
  const github = await listen(t, ({ url }, response) => response.writeHead(301, { location: places[url!.replace(/\/info.*/, '')] }).end());
  const { origin } = await start(t, { gitServers: { 'github.com': github } });
  const moved = async (name: string) => {
    const { status, headers } = await request(`${origin}/git/github.com${name}${REFS}`);
    return headers['x-cauldron-moved'] ?? status;
  };
  assert.equal(await moved('/old'), 'https://github.com/new.git');
  assert.equal(await moved('/away'), 'https://git.example.com/new.git');
  for (const name of ['/login', '/other', '/plain']) assert.equal(await moved(name), 502, name);
});

test('only Git gets through', async (t) => {
  const asked: string[] = [];
  const github = await listen(t, (question, response) => {
    asked.push(`${question.method} ${question.url} ${JSON.stringify(question.headers.cookie)}`);
    if (question.url!.startsWith('/no')) return void response.writeHead(403, { 'content-type': 'text/plain' }).end('You may not do this\n'.repeat(1000));
    if (question.url!.startsWith('/page')) return void response.writeHead(404, { 'content-type': 'text/html' }).end('<script>alert(1)</script>');
    response.writeHead(200, { 'content-type': 'text/html', 'set-cookie': 'a=b' }).end('<h1>Private</h1>');
  });
  const { origin } = await start(t, { gitServers: { 'github.com': github } });
  const ask = (path: string, method = 'GET') => request(origin, { method, path: `/git/${path}`, headers: { cookie: 'secret=1' } });
  for (const [path, method] of [
    ['github.com/'], ['github.com/acme/shop'], ['github.com/acme/shop.git/HEAD'], ['github.com/acme/shop/info/refs'],
    [`github.com/acme/../../x${REFS}`], [`github.com/acme/%2e%2e/x${REFS}`], [`github.com/acme%2fshop${REFS}`], [`github.com/a%0ab${REFS}`], [`github.com/a\\b${REFS}`],
    [`github.com/acme/shop${REFS}&x=1`], [`ada@github.com/acme/shop${REFS}`], [`github.com%2f@x/acme/shop${REFS}`],
    [`github.com/acme/shop${REFS}`, 'POST'], ['github.com/acme/shop/git-upload-pack'], [`github.com/acme/shop${REFS}`, 'DELETE'],
  ] as const) {
    assert.equal((await ask(path, method)).status, 404, `${method} ${path}`);
  }
  assert.deepEqual(asked, []);

  const wrong = await ask(`github.com/acme/shop${REFS}`);
  assert.equal(wrong.status, 502);
  assert.doesNotMatch(String(wrong.body), /Private/);
  assert.deepEqual(asked, [`GET /acme/shop${REFS} undefined`]);
  const refused = await ask(`github.com/no/shop${REFS}`);
  assert.deepEqual([refused.status, refused.body.length], [403, 4096]);
  const page = await ask(`github.com/page/shop${REFS}`);
  assert.deepEqual([page.status, page.headers['content-type'], page.body.length], [404, 'text/plain; charset=utf-8', 0]);
});

test('private addresses are out of reach', async (t) => {
  let isAsked = false;
  const local = new URL(await listen(t, (_, response) => void (isAsked = true, response.end())));
  const { origin } = await start(t);
  // Without encryption, there is no way at all. With it, the address is checked first.
  for (const host of [local.host, `localhost:${local.port}`, '192.168.1.1', '169.254.169.254']) {
    const { status, body } = await request(`${origin}/git/${host}/x${REFS}`);
    assert.equal(status, 403, `${host}: ${body}`);
  }
  assert.equal(isAsked, false);
});

test('only the page can use it', async (t) => {
  const { origin, port } = await start(t, { origins: ['http://localhost:5173'], gitServers: { 'github.com': 'http://127.0.0.1:1' } });
  const from = async (headers: Record<string, string>) => (await request(`${origin}/git/github.com/x${REFS}`, { headers })).status;
  // Nobody listens there, so whoever may use it learns that.
  const may: Record<string, string>[] = [{}, { origin }, { origin: 'http://localhost:5173' }, { 'sec-fetch-site': 'same-origin' }];
  for (const headers of may) assert.equal(await from(headers), 502, JSON.stringify(headers));
  const mayNot: Record<string, string>[] = [
    { origin: 'https://example.com' }, { origin: `http://8080.cauldron.localhost:${port}` }, { origin: 'null' },
    { 'sec-fetch-site': 'same-site' }, { 'sec-fetch-site': 'cross-site' }, { 'sec-fetch-mode': 'navigate', 'sec-fetch-site': 'same-origin' },
    { host: 'example.com' },
  ];
  for (const headers of mayNot) assert.equal(await from(headers), 403, JSON.stringify(headers));
});
