// `docker push localhost:5000/app` and back, if a container publishes that port. The registry is a stand-in on another
// port, so that nobody could reach it by its name.
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import http from 'node:http';
import net, { type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { openImageStore } from '../src/images.ts';
import { connectionOf } from '../src/way-out-node.ts';
import { FakeRegistry, sha256 } from './images/registry.ts';
import { layer, stream } from './images/store.ts';

/** Two stores that reach `registry` as localhost:5000, as two projects on one page. Other ports are of no container. */
async function setUp(t: TestContext, { hasThisPc = false } = {}) {
  const registry = await FakeRegistry.start(t);
  const real = Number(registry.host.split(':')[1]);
  registry.host = 'localhost:5000';
  registry.isStrict = true;
  const sockets = new Set<net.Socket>();
  t.after(() => sockets.forEach((socket) => socket.destroy()));
  const published = async (port: number) => {
    if (port !== 5000) return null;
    const socket = net.connect({ port: real, host: '127.0.0.1', allowHalfOpen: true });
    sockets.add(socket);
    await new Promise((resolve, reject) => socket.once('connect', resolve).once('error', reject));
    // From another thread, only the streams arrive.
    const { readable, writable } = connectionOf(socket);
    return { readable, writable };
  };
  const open = async () => {
    const folder = await mkdtemp(join(tmpdir(), 'cauldron-images-'));
    const store = await openImageStore({ folder, published, registries: { proxy: 'http://127.0.0.1:1/registry/', hasThisPc } });
    t.after(async () => {
      store.close();
      await rm(folder, { recursive: true, force: true });
    });
    return store;
  };
  const [ours, theirs] = [await open(), await open()];
  const layers = [layer('base', 3_000_000), layer('change')];
  for (const one of layers) await ours.addLayer(stream(one));
  const image = await ours.addImage(JSON.stringify({ os: 'linux', architecture: 'arm64', rootfs: { type: 'layers', diff_ids: layers.map(sha256) } }));
  return { registry, ours, theirs, image, layers };
}

const name = 'localhost:5000/shop/api:1.0';
const login = (user: object) => Buffer.from(JSON.stringify(user)).toString('base64url');

test('an image goes to a registry in a container and comes back', async (t) => {
  const { ours, theirs, image, layers } = await setUp(t);
  const sent: number[] = [];
  const { digest } = await ours.push({ id: image.id, name, login: null }, (news) => {
    if (news.step === 'uploading') sent.push(news.done);
  });
  assert.ok(sent.length > 1 && Math.max(...sent) > 2_900_000, 'it says how far it is');
  const pulled = await theirs.pull({ name, platforms: ['linux/arm64'], login: null }, () => {});
  assert.equal(pulled.id, image.id);
  assert.deepEqual(pulled.names, [name]);
  assert.deepEqual(pulled.digests, [`localhost:5000/shop/api@${digest}`]);
  assert.deepEqual(Buffer.concat(await Array.fromAsync(await theirs.readLayer(sha256(layers[0]!)))), layers[0]);
});

for (const access of ['basic', 'token'] as const) {
  test(`it gets the login, with ${access}`, async (t) => {
    const { registry, ours, theirs, image } = await setUp(t);
    registry.access = access;
    registry.user = { name: 'ada', password: 'secret' };
    const right = login({ username: 'ada', password: 'secret' });
    await assert.rejects(ours.push({ id: image.id, name, login: null }, () => {}), /push access denied/);
    await assert.rejects(ours.checkLogin({ registry: 'localhost:5000', login: login({ username: 'ada', password: 'wrong' }) }), /unauthorized/i);
    await ours.checkLogin({ registry: 'localhost:5000', login: right });
    await ours.push({ id: image.id, name, login: right }, () => {});
    assert.equal((await theirs.pull({ name, platforms: [], login: right }, () => {})).id, image.id);
  });
}

test('a page never asks the PC for a port that no container has', async (t) => {
  const { ours, image } = await setUp(t);
  const asked: string[] = [];
  const pc = http.createServer((request, response) => (asked.push(request.url!), response.end('{}')));
  await new Promise<void>((resolve) => pc.listen(0, '127.0.0.1', resolve));
  t.after(() => pc.close());
  const port = (pc.address() as AddressInfo).port;
  for (const host of [`localhost:${port}`, `127.0.0.1:${port}`]) {
    const refused = { name: 'ImageError', message: new RegExp(`${host}: connect: connection refused`) };
    await assert.rejects(ours.push({ id: image.id, name: `${host}/app`, login: null }, () => {}), refused);
    await assert.rejects(ours.pull({ name: `${host}/app`, platforms: [], login: null }, () => {}), refused);
  }
  assert.deepEqual(asked, []);
});

test('a registry in a container cannot send the page to other places', async (t) => {
  const { registry, theirs } = await setUp(t);
  const asked: string[] = [];
  const home = http.createServer((request, response) => (asked.push(request.url!), response.end('{}')));
  await new Promise<void>((resolve) => home.listen(0, '127.0.0.1', resolve));
  t.after(() => home.close());
  registry.misbehave = (_, response) => {
    response.writeHead(307, { location: `http://127.0.0.1:${(home.address() as AddressInfo).port}/`, 'content-length': 0 }).end();
    return true;
  };
  await assert.rejects(theirs.pull({ name, platforms: [], login: null }, () => {}), /connection refused/);
  registry.misbehave = (_, response) => {
    response.writeHead(307, { location: 'http://192.0.2.1/', 'content-length': 0 }).end();
    return true;
  };
  await assert.rejects(theirs.pull({ name, platforms: [], login: null }, () => {}), /sends us to 192\.0\.2\.1/);
  assert.deepEqual(asked, []);
});

test('the engine for Node also has the registries of its PC, as Docker', async (t) => {
  const { ours, theirs, image } = await setUp(t, { hasThisPc: true });
  const other = await FakeRegistry.start(t);
  for (const host of ['localhost:5000', other.host]) {
    await ours.push({ id: image.id, name: `${host}/app`, login: null }, () => {});
    assert.equal((await theirs.pull({ name: `${host}/app`, platforms: [], login: null }, () => {})).id, image.id);
  }
});
