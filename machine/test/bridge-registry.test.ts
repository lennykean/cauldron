import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { openImageStore } from '../src/images.ts';
import { bridgeFetch } from '../src/images/local-registry.ts';
import { parseReference } from '../src/images/reference.ts';
import { checkLogin, endpoints, Repository, searchRegistry } from '../src/images/registry.ts';
import { connectionOf } from '../src/way-out-node.ts';
import { FakeRegistry } from './images/registry.ts';
import { ARM, layer } from './images/store.ts';

async function line(registry: FakeRegistry) {
  const socket = connect(Number(registry.host.split(':')[1]), '127.0.0.1');
  await once(socket, 'connect');
  return connectionOf(socket);
}

test('Pages follows the live bridge for login, pull, push and search, keeping published ports local', async t => {
  const registry = await FakeRegistry.start(t);
  const folder = await mkdtemp(join(tmpdir(), 'cauldron-bridge-images-'));
  let connected = false;
  const hosts: string[] = [];
  const store = await openImageStore({
    folder,
    registries: { proxy: 'cauldron-static:/registry/' },
    published: async port => port === 5000 ? line(registry) : null,
    bridge: {
      isUp: () => connected,
      connect: async (host, port) => {
        hosts.push(host + ':' + port);
        return line(registry);
      },
    },
  });
  t.after(async () => {
    store.close();
    await rm(folder, { recursive: true, force: true });
  });
  assert.equal(store.canPull, false);
  const added = registry.add('app:1', { layers: [layer('one')] });
  const pull = (host: string) => store.pull({ name: host + '/app:1', platforms: ARM, login: null }, () => {});
  assert.equal((await pull('localhost:5000')).id, added.id);
  assert.equal(hosts.length, 0);
  connected = true;
  assert.equal(store.canPull, true);
  registry.access = 'basic';
  registry.user = { name: 'me', password: 'test', identity: 'long-lived' };
  const login = Buffer.from(JSON.stringify({ username: 'me', password: 'test' })).toString('base64');
  await store.checkLogin({ registry: 'example.org:5443', login });
  assert.ok(hosts.includes('example.org:5443'));
  registry.access = 'open';
  const other = registry.add('app:1', { layers: [layer('two')] });
  const image = await pull('example.org');
  assert.equal(image.id, other.id);
  await store.push({ id: image.id, name: 'example.org/app:2', login: null }, () => {});
  assert.ok(registry.requests.some(r => r.method === 'PUT' && r.path === '/v2/app/manifests/2'));
  registry.misbehave = (_, response) => Boolean(response.end('{"results":[]}'));
  const search = () => store.search({ registry: 'docker.io', term: 'app', limit: 1 });
  assert.deepEqual(await search(), []);
  assert.ok(hosts.includes('index.docker.io:443'));
  connected = false;
  assert.equal(store.canPull, false);
  await assert.rejects(search(), /Turn on the bridge/);
});

test('bridge registry requests require HTTPS and never forward logins to redirected hosts', async t => {
  const registry = await FakeRegistry.start(t);
  const storage = await FakeRegistry.start(t);
  let location = 'https://files.example/layer';
  registry.misbehave = (_, response) => Boolean(response.writeHead(307, { location }).end());
  storage.misbehave = (_, response) => Boolean(response.end('layer'));
  const ask = bridgeFetch(async host => line(host === 'files.example' ? storage : registry));
  const url = 'https://example.org/blob';
  const headers = { authorization: 'Bearer test' };
  assert.equal(await (await ask(url, { headers })).text(), 'layer');
  assert.equal(registry.requests[0].authorization, headers.authorization);
  assert.equal(storage.requests[0].authorization, undefined);
  await assert.rejects(ask(url, { method: 'POST', body: new URLSearchParams({ refresh_token: 'test' }) }), /redirect a login/);
  location = 'http://files.example/layer';
  await assert.rejects(ask(url, { headers }), /HTTPS/);
  await assert.rejects(ask('http://example.org/token', { headers }), /HTTPS/);
  assert.equal(storage.requests.length, 1);
});

test('push preserves the registry login on equivalent HTTPS upload origins', async t => {
  const registry = await FakeRegistry.start(t);
  const ask = bridgeFetch(async () => line(registry));
  const access = { proxy: 'cauldron-static:/registry/', bridge: () => ask };
  registry.misbehave = (request, response) => {
    if (request.method === 'PUT') return Boolean(response.writeHead(201).end());
    if (!request.headers.authorization) return Boolean(response.writeHead(401, { 'www-authenticate': 'Basic' }).end());
    return Boolean(response.writeHead(202, { location: '123' }).end());
  };
  for (const host of ['example.org:443', 'EXAMPLE.org']) {
    const image = parseReference(host + '/app:1');
    const [endpoint] = endpoints(image, access);
    const repo = new Repository(image, endpoint, { username: 'me', password: 'test' }, new Map(), new AbortController().signal, 'push');
    await repo.upload(new Blob(['bytes']), 'sha256:abc');
    const [post, put] = registry.requests.slice(-2);
    assert.ok(post.authorization);
    assert.equal(put.method, 'PUT');
    assert.equal(put.authorization, post.authorization, host);
  }
});

test('push resolves the upload location on the final server without forwarding the registry login', async t => {
  const registry = await FakeRegistry.start(t);
  const storage = await FakeRegistry.start(t);
  registry.misbehave = (request, response) => {
    if (!request.headers.authorization) return Boolean(response.writeHead(401, { 'www-authenticate': 'Basic' }).end());
    return Boolean(response.writeHead(307, { location: 'https://files.example/sessions/' }).end());
  };
  storage.misbehave = (request, response) => request.method === 'POST'
    ? Boolean(response.writeHead(202, { location: '123' }).end())
    : Boolean(response.writeHead(201).end());
  const ask = bridgeFetch(async host => line(host === 'files.example' ? storage : registry));
  const repo = new Repository(parseReference('example.org/app:1'), {
    address: 'https://example.org', isMirror: false, fetch: ask,
  }, { username: 'me', password: 'test' }, new Map(), new AbortController().signal, 'push');
  await repo.upload(new Blob(['bytes']), 'sha256:abc');
  assert.ok(registry.requests[1].authorization);
  assert.deepEqual(storage.requests.map(r => [r.method, r.path, r.authorization]), [
    ['POST', '/sessions/', undefined],
    ['PUT', '/sessions/123?digest=sha256%3Aabc', undefined],
  ]);
});

test('failed searches and same-host token challenges release all six registry connections', { timeout: 10_000 }, async t => {
  const registry = await FakeRegistry.start(t);
  const ask = bridgeFetch(async () => line(registry));
  const access = { proxy: 'cauldron-static:/registry/', bridge: () => ask };
  const search = () => searchRegistry('registry.example', 'app', 1, access);
  registry.misbehave = (_, response) => Boolean(response.writeHead(429).end('busy'));
  for (let i = 0; i < 6; i++) await assert.rejects(search(), /fewer questions/);

  const login = Buffer.from(JSON.stringify({ username: 'me', password: 'test' })).toString('base64');
  registry.misbehave = (request, response) => {
    if (request.url?.startsWith('/token')) return Boolean(response.writeHead(403).end('denied'));
    return Boolean(response.writeHead(401, { 'www-authenticate': 'Bearer realm="https://registry.example/token"' }).end('authenticate'));
  };
  await Promise.all(Array.from({ length: 6 }, () =>
    assert.rejects(checkLogin('registry.example', login, access), { kind: 'denied' })));
  assert.equal(registry.requests.filter(r => r.path.startsWith('/token')).length, 6);

  registry.misbehave = (_, response) => Boolean(response.end('{"results":[]}'));
  assert.deepEqual(await search(), []);
});
