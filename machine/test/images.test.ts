// The image store with registries of its own: node --test machine/test/images.test.ts
// images/test compares the files of real images with Docker.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readdir, readFile, rm, writeFile, truncate } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { gzipSync } from 'node:zlib';
import { openImageStore } from '../src/images.ts';
import { Catalog } from '../src/images/catalog.ts';
import type { Image, PullProgress } from '../src/types.ts';
import { fail, FakeRegistry, noise, sha256, tar } from './images/registry.ts';
import { ARM, expectedStores, layer, setUp, stream } from './images/store.ts';

test('a pull leaves the stores that the kernel needs', async (t) => {
  const { registry, pull, folder, stores, reopen } = await setUp(t);
  const layers = [layer('one', 3_000_000), layer('two')];
  const added = registry.add('app:1', { layers });
  const { image, news, steps } = await pull('app:1');
  const name = `${registry.host}/app`;
  assert.deepEqual({ ...image, config: undefined }, {
    id: added.id,
    names: [`${name}:1`],
    digests: [`${name}@${added.manifest}`],
    layers: layers.map((archive) => ({ digest: sha256(archive), size: archive.length })),
    config: undefined,
  });
  assert.equal(sha256(image.config), image.id);
  assert.deepEqual(await stores(), expectedStores(image));
  for (const archive of layers) {
    const stored = await readFile(path.join(folder, `layer-${sha256(archive).slice(7)}.tar`));
    assert.equal(sha256(stored), sha256(archive));
  }
  const index = await readFile(path.join(folder, `image-${image.id.slice(7)}.index`));
  assert.equal(index.toString('latin1', 0, 8), 'wcitree2');

  assert.deepEqual(news.slice(0, 2), added.layers.map((layer) => ({ layer, step: 'found', size: registry.blobs.get(layer)!.length })));
  for (const layer of added.layers) assert.deepEqual(steps(layer), ['found', 'downloading', 'downloaded', 'finished']);
  const last = news.findLast((piece) => piece.step === 'downloading')!;
  assert.ok(last.step === 'downloading' && last.done === last.total);
  assert.deepEqual(await (await reopen()).list(), [image]);
});

test('a look at an image brings its config and not its layers, and nothing is kept', async (t) => {
  const { registry, store, stores, pull } = await setUp(t);
  const one = layer('one');
  const added = registry.add('app:1', { layers: [one, layer('two'), one] });
  const look = (name: string) => store.look({ name: `${registry.host}/${name}`, platforms: ARM, login: null });
  const { config, download } = await look('app:1');
  const sizes = [...new Set(added.layers)].map((digest) => registry.blobs.get(digest)!.length);
  assert.equal(sha256(config), added.id);
  assert.equal(download, sizes[0]! + sizes[1]!, 'each layer counts once');
  assert.deepEqual(registry.downloads, [added.id.slice(7)]);
  assert.deepEqual([await stores(), await store.list()], [[], []]);
  await assert.rejects(look('other:1'), { kind: 'notFound' });

  // The pull knows the manifest already, and only asks whether it is still the same.
  registry.requests.length = 0;
  await pull('app:1');
  const manifests = () => registry.requests.filter(({ path }) => path.includes('/manifests/')).map(({ method }) => method);
  assert.deepEqual(manifests(), ['HEAD']);
  const second = registry.add('app:2', { layers: [one, layer('three', 5000)] });
  assert.equal((await look('app:2')).download, registry.blobs.get(second.layers[1]!)!.length, 'the first layer is here');

  const next = registry.add('app:1', { layers: [layer('four')] });
  assert.equal(sha256((await look('app:1')).config), next.id, 'the name stands for something else now');
});

test('something that is no image comes as its archive, and nothing is kept', async (t) => {
  const { registry, store, stores } = await setUp(t);
  const added = registry.add('features/hello:1', { layers: [tar({ 'install.sh': 'echo hello' })] });
  const fetch = (name: string) => store.artifact({ name: `${registry.host}/${name}`, platforms: [], login: null });
  const { digest, data } = await fetch('features/hello:1');
  assert.equal(digest, added.manifest);
  assert.deepEqual(Buffer.from(data, 'base64'), registry.blobs.get(added.layers[0]!));
  assert.deepEqual([await stores(), await store.list()], [[], []]);
  await assert.rejects(fetch('features/other:1'), { kind: 'notFound' });
  registry.add('app:1', { layers: [layer('one'), layer('two')] });
  await assert.rejects(fetch('app:1'), /app:1 is not an archive/);
});

test('the same image is not downloaded again', async (t) => {
  const { registry, pull } = await setUp(t);
  registry.add('app:1', { layers: [layer('one')] });
  const { image } = await pull('app:1');
  registry.requests.length = 0;
  const again = await pull('app:1');
  assert.deepEqual(again.image, image);
  assert.deepEqual(again.news, []);
  // HEAD does not count towards the limit of Docker Hub.
  assert.deepEqual(registry.requests.map(({ method }) => method), ['HEAD']);
  registry.requests.length = 0;
  const byDigest = await pull(`app@${registry.tags.get('app:1')}`);
  assert.equal(byDigest.image.id, image.id);
  // Only whether we may have it.
  assert.deepEqual(registry.requests.map(({ method }) => method), ['HEAD']);
});

test('a name moves to the new version of an image', async (t) => {
  const { registry, pull, stores, store } = await setUp(t);
  const base = layer('base', 100_000);
  const old = registry.add('app:latest', { layers: [base, layer('old')] });
  const first = await pull('app:latest');
  const added = registry.add('app:latest', { layers: [base, layer('new')] });
  const second = await pull('app:latest');
  assert.deepEqual(second.steps(added.layers[0]), ['found', 'exists']);
  const list = await store.list();
  assert.deepEqual(list.map(({ id, names }) => [id, names]), [
    [old.id, []],
    [added.id, [`${registry.host}/app:latest`]],
  ]);
  // The old one still knows where it came from.
  assert.deepEqual(list[0].digests, [`${registry.host}/app@${old.manifest}`]);
  assert.deepEqual(await stores(), expectedStores(first.image, second.image));
});

test('pulls at the same time share their layers', async (t) => {
  const { registry, pull, stores } = await setUp(t);
  const base = layer('base', 2_000_000);
  const { layers: [shared] } = registry.add('a:1', { layers: [base, layer('a')] });
  registry.add('b:1', { layers: [base, layer('b')] });
  const all = await Promise.all([pull('a:1'), pull('b:1'), pull('a:1')]);
  assert.equal(registry.downloads.filter((digest) => shared.endsWith(digest)).length, 1);
  for (const { steps } of all) assert.equal(steps(shared).at(-1), 'finished');
  assert.deepEqual(await stores(), expectedStores(all[0].image, all[1].image));
});

test('an image can have the same layer more than once', async (t) => {
  const { registry, pull } = await setUp(t);
  const [empty, other] = [tar({}), layer('x')];
  const { layers } = registry.add('app:1', { layers: [empty, other, empty] });
  const { image, news } = await pull('app:1');
  assert.deepEqual(image.layers.map(({ digest }) => digest), [empty, other, empty].map(sha256));
  assert.equal(news.filter(({ step }) => step === 'found').length, 2);
  assert.equal(registry.downloads.filter((digest) => layers[0].endsWith(digest)).length, 1);
});

test('every kind of compression gives the same layer', async (t) => {
  const { registry, pull, store } = await setUp(t);
  const archive = tar({ text: 'something that can be compressed, '.repeat(100_000), noise: noise(300_000) });
  registry.add('app:gzip', { layers: [archive] });
  registry.add('app:zstd', { layers: [archive], compression: 'zstd', config: { created: '1' } });
  registry.add('app:none', { layers: [archive], compression: 'none', config: { created: '2' } });
  for (const tag of ['gzip', 'zstd', 'none']) {
    const { image } = await pull(`app:${tag}`);
    assert.deepEqual(image.layers, [{ digest: sha256(archive), size: archive.length }]);
  }
  assert.equal((await store.list()).length, 3);
});

test('the first platform that an image has counts', async (t) => {
  const { registry, pull } = await setUp(t);
  const image = (architecture: string) => registry.add(null, { layers: [layer(architecture)], architecture });
  const [arm, intel, power] = ['arm64', 'amd64', 'ppc64le'].map(image);
  const list = registry.addList('app:all', { 'unknown/unknown': power, 'linux/amd64': intel, 'linux/arm64/v8': arm });
  registry.addList('app:old', { 'linux/amd64': intel, 'linux/ppc64le': power });
  registry.tags.set('app:power', power.manifest);
  const { image: best } = await pull('app:all');
  assert.equal(best.id, arm.id);
  // As in Docker, it is the digest of the list.
  assert.deepEqual(best.digests, [`${registry.host}/app@${list}`]);
  assert.equal((await pull('app:old')).image.id, intel.id);
  assert.equal((await pull('app:all', { platforms: ['linux/amd64'] })).image.id, intel.id);
  assert.equal((await pull('app:all')).image.id, arm.id);
  await assert.rejects(pull('app:all', { platforms: ['linux/s390x'] }), { kind: 'notFound', message: /^no matching manifest for linux\/s390x in the manifest list entries/ });
  await assert.rejects(pull('app:power'), { kind: 'notFound', message: /its platform \(linux\/ppc64le\) does not match/ });
});

test('says the same as Docker if there is no such image', async (t) => {
  const { registry, pull } = await setUp(t);
  await assert.rejects(pull('nothing:1'), { kind: 'notFound', message: `manifest for ${registry.host}/nothing:1 not found: manifest unknown: manifest unknown` });
});

// --- Who may pull -------------------------------------------------------------------

test('gets a token if the registry wants one, and a new one when it is used up', async (t) => {
  const { registry, pull } = await setUp(t);
  registry.access = 'token';
  registry.tokenUses = 3;
  registry.add('app:1', { layers: Array.from({ length: 5 }, (_, i) => layer(`file-${i}`)) });
  await pull('app:1');
  const tokens = registry.requests.filter(({ path }) => path.startsWith('/token'));
  assert.equal(tokens[0].path, '/token?service=test&scope=repository%3Ax%3Apull');
  assert.ok(tokens.length > 1);
});

test('signs in', async (t) => {
  const { registry, pull } = await setUp(t);
  registry.user = { name: 'me', password: 'p:ä' };
  const login = { username: 'me', password: 'p:ä', serveraddress: registry.host };
  for (const access of ['token', 'basic'] as const) {
    registry.access = access;
    const tag = registry.add(`${access}:1`, { layers: [layer(access)] });
    await assert.rejects(pull(`${access}:1`), { kind: 'denied', message: /^pull access denied for .*, repository does not exist or may require 'docker login'/ });
    await assert.rejects(pull(`${access}:1`, { login: { ...login, password: 'wrong' } }), { kind: 'denied', message: /pull access denied/ });
    assert.equal((await pull(`${access}:1`, { login })).image.id, tag.id);
  }
});

test('an image that is there already still needs its login', async (t) => {
  const { registry, pull } = await setUp(t);
  registry.access = 'token';
  registry.user = { name: 'me', password: 'secret' };
  const { manifest, id } = registry.add('app:1', { layers: [layer('private')] });
  const login = { username: 'me', password: 'secret' };
  await pull('app:1', { login });
  for (const name of ['app:1', `app@${manifest}`]) {
    await assert.rejects(pull(name), { kind: 'denied' });
    assert.equal((await pull(name, { login })).image.id, id);
  }
});

test('signs in with a token instead of a password', async (t) => {
  const { registry, pull } = await setUp(t);
  registry.access = 'token';
  registry.user = { name: 'me', password: 'secret', identity: 'long-lived' };
  const { id } = registry.add('app:1', { layers: [layer('x')] });
  await assert.rejects(pull('app:1', { login: { identitytoken: 'wrong' } }), { kind: 'denied', message: /pull access denied/ });
  assert.equal((await pull('app:1', { login: { username: '<token>', identitytoken: 'long-lived' } })).image.id, id);
  registry.add('app:2', { layers: [layer('y')] });
  registry.requests.length = 0;
  await pull('app:2', { login: { registrytoken: registry.newToken(10) } });
  assert.ok(registry.requests.every(({ path }) => !path.startsWith('/token')));
});

test('checks a login, without asking a mirror', async (t) => {
  const { registry, reopen } = await setUp(t);
  const mirror = await FakeRegistry.start(t);
  const store = await reopen({ mirrors: { [registry.host]: `http://${mirror.host}` } });
  registry.user = { name: 'me', password: 'secret', identity: 'long-lived' };
  const check = (login: object) => store.checkLogin({ registry: registry.host, login: Buffer.from(JSON.stringify(login)).toString('base64') });

  // The words are Docker's.
  registry.access = 'basic';
  assert.deepEqual(await check({ username: 'me', password: 'secret' }), { identityToken: '' });
  const refused = `login attempt to http://${registry.host}/v2/ failed with status: 401 Unauthorized`;
  await assert.rejects(check({ username: 'me', password: 'wrong' }), { name: 'ImageError', kind: 'denied', message: refused });
  await assert.rejects(check({}), { kind: 'failed', message: `Get "http://${registry.host}/v2/": no basic auth credentials` });

  registry.access = 'token';
  registry.requests.length = 0;
  assert.deepEqual(await check({ username: 'me', password: 'secret' }), { identityToken: 'long-lived' });
  const [, token] = registry.requests.map(({ path }) => path);
  assert.equal(token, '/token?service=test&account=me&client_id=docker&offline_token=true');
  assert.deepEqual(await check({ identitytoken: 'long-lived' }), { identityToken: '' });
  await assert.rejects(check({ username: 'me', password: 'wrong' }), {
    kind: 'denied',
    message: `Get "http://${registry.host}/v2/": unauthorized: incorrect username or password`,
  });
  assert.deepEqual(mirror.requests, []);
});

test('Pages reports unavailable registries without a request or retry', async (t) => {
  const { store } = await setUp(t, { proxy: 'cauldron-static:/registry/' });
  Object.assign(globalThis, { location: new URL('https://example.test/pages/') });
  t.after(() => { Reflect.deleteProperty(globalThis, 'location'); });
  const requests = t.mock.method(globalThis, 'fetch', async () => { throw new TypeError('Failed to fetch'); });
  const results = await Promise.allSettled([
    store.pull({ name: 'alpine', platforms: ARM, login: null }, () => {}),
    store.search({ registry: 'docker.io', term: 'alpine', limit: 5 }),
  ]);
  const failures = results.map(result => result.status === 'rejected' && [result.reason.kind, result.reason.message]);
  const unavailable = ['failed', 'This site can’t download images by itself. Turn on the bridge or use the Cauldron extension.'];
  assert.deepEqual({ failures, requests: requests.mock.callCount() }, { failures: [unavailable, unavailable], requests: 0 });
});

test('searches in a registry, without asking a mirror', async (t) => {
  const { registry, reopen } = await setUp(t);
  const mirror = await FakeRegistry.start(t);
  const store = await reopen({ mirrors: { [registry.host]: `http://${mirror.host}` } });
  let answer = [200, '{"results":[{"name":"redis","description":"Fast","star_count":9,"is_official":true},{"name":"a/redis","description":null}]}'] as [number, string];
  const asked: string[] = [];
  registry.misbehave = ({ url }, response) => Boolean(asked.push(url!) && response.writeHead(answer[0]).end(answer[1]));
  const search = (limit = 25) => store.search({ registry: registry.host, term: 'red & blue', limit });
  assert.deepEqual(await search(), [
    { name: 'redis', description: 'Fast', stars: 9, isOfficial: true },
    { name: 'a/redis', description: '', stars: 0, isOfficial: false },
  ]);
  assert.deepEqual(asked, ['/v1/search?q=red+%26+blue&n=25']);
  assert.equal((await search(1)).length, 1);
  for (const [status, body, reason] of [
    [404, '', 'has no search'],
    [429, '', 'wants fewer questions'],
    [200, '<html>', 'nobody can read'],
  ] as const) {
    answer = [status, body];
    await assert.rejects(search(), { kind: 'failed', message: new RegExp(reason) });
  }
  assert.deepEqual(mirror.requests, []);
});

test('says why the server for tokens refuses a login', async (t) => {
  const { registry, store } = await setUp(t);
  registry.access = 'token';
  const answers: [status: number, body: string, kind: string, reason: string][] = [
    // Docker Hub has a form of its own.
    [401, '{"details": "incorrect username or password"}', 'denied', 'unauthorized: incorrect username or password'],
    [401, '{"errors": [{"code": "UNAUTHORIZED", "message": "the password is too old"}]}', 'denied', 'unauthorized: the password is too old'],
    [401, 'go away', 'denied', 'unauthorized: authentication required'],
    [403, '{"errors": [{"code": "DENIED", "message": "not you"}]}', 'denied', 'denied: not you'],
    [418, 'no', 'failed', "received unexpected HTTP status: 418 I'm a Teapot"],
    [200, '{}', 'failed', 'authorization server did not include a token in the response'],
  ];
  for (const [status, body, kind, reason] of answers) {
    registry.misbehave = ({ url }, response) => url!.startsWith('/token') && Boolean(response.writeHead(status).end(body));
    const login = Buffer.from('{"username": "me", "password": "x"}').toString('base64');
    await assert.rejects(store.checkLogin({ registry: registry.host, login }), { kind, message: `Get "http://${registry.host}/v2/": ${reason}` });
  }
});

test('a login does not go along to another server', async (t) => {
  const { registry, pull } = await setUp(t);
  const storage = await FakeRegistry.start(t);
  registry.access = 'token';
  registry.add('app:1', { layers: [layer('x')] });
  registry.blobs.forEach((data) => storage.put(data));
  registry.misbehave = ({ url, headers }, response) => {
    if (!url!.includes('/blobs/') || !headers.authorization) return false;
    response.writeHead(307, { location: `http://localhost:${storage.host.split(':')[1]}${url}` }).end();
    return true;
  };
  await pull('app:1');
  assert.equal(storage.downloads.length, 2);
  assert.deepEqual(storage.requests.map(({ authorization }) => authorization), [undefined, undefined]);
});

test('asks a mirror first, and the registry itself if the mirror cannot help', async (t) => {
  const mirror = await FakeRegistry.start(t);
  const mirrors: Record<string, string> = {};
  const { registry, pull } = await setUp(t, { mirrors });
  mirrors[registry.host] = `http://${mirror.host}`;
  registry.add('app:1', { layers: [layer('x')] });
  registry.add('app:2', { layers: [layer('y')] });
  registry.blobs.forEach((data) => mirror.put(data));
  mirror.tags.set('app:1', registry.tags.get('app:1')!);
  await pull('app:1');
  assert.equal(registry.requests.length, 0);
  await pull('app:2');
  assert.ok(registry.requests.length > 0);
});

// --- When something goes wrong ----------------------------------------------------------

/** Breaks the connection several times in the middle of this layer. Returns the ranges that were asked for. */
function breakDownload(registry: FakeRegistry, digest: string, knowsRanges: boolean): (string | undefined)[] {
  const data = registry.blobs.get(digest)!;
  const ranges: (string | undefined)[] = [];
  registry.misbehave = ({ url, headers: { range } }, response) => {
    if (!url!.endsWith(digest)) return false;
    ranges.push(range);
    const isPart = range !== undefined && knowsRanges;
    const start = isPart ? Number(/\d+/.exec(range)![0]) : 0;
    const end = ranges.length < 4 ? ranges.length * 1_000_000 - 7 : data.length;
    response.writeHead(isPart ? 206 : 200, {
      'content-length': data.length - start,
      ...(isPart ? { 'content-range': `bytes ${start}-${data.length - 1}/${data.length}` } : {}),
    });
    response.write(data.subarray(start, end));
    if (end === data.length) response.end();
    else setTimeout(() => response.destroy(), 50);
    return true;
  };
  return ranges;
}

for (const knowsRanges of [true, false]) {
  test(`goes on where the connection broke, ${knowsRanges ? 'with' : 'without'} ranges`, async (t) => {
    const { registry, pull } = await setUp(t);
    const archive = layer('large', 4_000_000);
    const added = registry.add('app:1', { layers: [archive] });
    const ranges = breakDownload(registry, added.layers[0], knowsRanges);
    const { image, news } = await pull('app:1');
    assert.equal(image.layers[0].digest, sha256(archive));
    assert.equal(ranges.length, 4);
    assert.ok(ranges.slice(1).every((range) => /^bytes=\d+-$/.test(range!)), String(ranges));
    const done = news.flatMap((piece) => (piece.step === 'downloading' ? piece.done : []));
    assert.deepEqual(done, done.toSorted((a, b) => a - b));
    assert.equal(news.filter(({ step }) => step === 'downloaded').length, 1);
  });
}

test('tries again when the registry is busy', async (t) => {
  const { registry, pull } = await setUp(t);
  registry.add('app:1', { layers: [layer('x')] });
  const seen = new Map<string, number>();
  // The first request for everything fails, in turn with another status.
  registry.misbehave = ({ url }, response) => {
    const times = (seen.get(url!) ?? 0) + 1;
    seen.set(url!, times);
    if (times > 1) return false;
    fail(response, seen.size % 2 ? 429 : 503, 'UNAVAILABLE', 'too busy');
    return true;
  };
  await pull('app:1');
  assert.ok(seen.size >= 3);
});

test('refuses what is not what it should be, and keeps nothing of it', async (t) => {
  const { registry, pull, store, stores } = await setUp(t);
  const good = layer('good', 500_000);
  const cases: [name: string, damage: (added: ReturnType<FakeRegistry['add']>) => void, message: RegExp][] = [
    ['another bit', ({ layers: [digest] }) => (registry.blobs.get(digest)![250_000] ^= 1), /filesystem layer verification failed for digest sha256:/],
    ['no archive', ({ layers: [digest] }) => registry.blobs.set(digest, noise(registry.blobs.get(digest)!.length)), /failed to register layer: .*not a tar archive/],
    ['more bytes', ({ layers: [digest] }) => registry.blobs.set(digest, Buffer.concat([registry.blobs.get(digest)!, noise(100)])), /more bytes than its manifest says/],
    ['another config', ({ id }) => registry.blobs.set(id, Buffer.from('{}')), /config of .* is damaged: expected sha256:/],
    ['another manifest', ({ manifest }) => registry.blobs.set(manifest, Buffer.from('{}')), /manifest of .* is damaged: expected sha256:/],
    ['no layer', ({ layers: [digest] }) => registry.blobs.delete(digest), /received unexpected HTTP status: 404/],
  ];
  for (const [name, damage, message] of cases) {
    const added = registry.add('app:1', { layers: [layer(name, 500_000)] });
    damage(added);
    await assert.rejects(pull('app:1'), { name: 'ImageError', message }, name);
  }
  registry.add('app:1', { layers: [good], config: { rootfs: { type: 'layers', diff_ids: [sha256('something else')] } } });
  await assert.rejects(pull('app:1'), /wrong diff id calculated on extraction/);
  assert.deepEqual(await store.list(), []);
  // Good layers stay for a while. The one with another config can be complete before the pull fails.
  const storesOf = (archive: Buffer) => ['index', 'tar'].map((kind) => `layer-${sha256(archive).slice(7)}.${kind}`);
  const alsoGood = storesOf(layer('another config', 500_000));
  assert.deepEqual((await stores()).filter((name) => !alsoGood.includes(name)), storesOf(good));
});

test('refuses documents that say two things', async (t) => {
  const { registry, pull, stores } = await setUp(t);
  const { manifest } = registry.add('app:1', { layers: [layer('x')] });
  const list = registry.addList('app:list', { 'linux/arm64': { manifest } });
  const read = (digest: string) => JSON.parse(registry.blobs.get(digest)!.toString());
  // A program that checks images could see another image in it than the one that runs.
  registry.putDocument('app:both', { ...read(manifest), manifests: read(list).manifests });
  await assert.rejects(pull('app:both'), { name: 'ImageError', message: /is neither an image nor a list of images/ });
  registry.putDocument('app:old', { schemaVersion: 1, name: 'app', tag: 'old', fsLayers: [], history: [] });
  await assert.rejects(pull('app:old'), { name: 'ImageError', message: /the format of 2015/ });
  registry.putDocument('app:chart', { schemaVersion: 2, config: read(manifest).config, layers: [] });
  await assert.rejects(pull('app:chart'), { name: 'ImageError', message: /another number of layers in its config/ });
  registry.misbehave = ({ url, method }, response) => {
    if (!url!.endsWith('/manifests/1') || method !== 'GET') return false;
    response.writeHead(200, { 'docker-content-digest': sha256('something else') }).end(registry.blobs.get(manifest));
    return true;
  };
  await assert.rejects(pull('app:1'), { name: 'ImageError', message: /is damaged: expected sha256:/ });
  assert.deepEqual(await stores(), []);
});

test('passes on what the registry says when somebody has pulled too much', async (t) => {
  const { registry, pull } = await setUp(t);
  registry.add('app:1', { layers: [layer('x')] });
  registry.misbehave = (_, response) => {
    fail(response, 429, 'TOOMANYREQUESTS', 'You have reached your pull rate limit.', { 'retry-after': '3600' });
    return true;
  };
  await assert.rejects(pull('app:1'), { kind: 'failed', message: 'toomanyrequests: You have reached your pull rate limit.' });
  // Asking again would not help.
  assert.equal(registry.requests.length, 1);
});

test('a pull by digest leaves the tag where it is', async (t) => {
  const { registry, pull, store } = await setUp(t);
  const old = registry.add('app:1', { layers: [layer('old')] });
  const added = registry.add('app:1', { layers: [layer('new')] });
  await pull('app:1');
  // Docker ignores a tag in front of a digest too.
  const { image } = await pull(`app:1@${old.manifest}`);
  assert.deepEqual([image.names, image.digests], [[], [`${registry.host}/app@${old.manifest}`]]);
  assert.deepEqual((await store.list()).map(({ id, names }) => [id, names.length]), [[added.id, 1], [old.id, 0]]);
});

test('a pull can be stopped, and the next one uses what is there', async (t) => {
  const { registry, pull, stores } = await setUp(t);
  const [small, large] = [layer('small'), layer('large', 3_000_000)];
  const { layers: [first, second] } = registry.add('app:1', { layers: [small, large] });
  const stop = new AbortController();
  const [smallIsThere, largeHasBegun] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  let connections = 0;
  registry.misbehave = ({ url }, response) => {
    if (!url!.endsWith(second) || connections++ > 0) return false;
    response.writeHead(200).write(registry.blobs.get(second)!.subarray(0, 2_000_000));
    largeHasBegun.resolve();
    return true;
  };
  Promise.all([smallIsThere.promise, largeHasBegun.promise]).then(() => stop.abort(new Error('stopped')));
  const onNews = ({ layer, step }: PullProgress) => {
    if (layer === first && step === 'finished') smallIsThere.resolve();
  };
  await assert.rejects(pull('app:1', { signal: stop.signal, onNews }), /stopped/);
  const { image, steps } = await pull('app:1');
  assert.deepEqual(steps(first), ['found', 'exists']);
  assert.equal(steps(second).at(-1), 'finished');
  // Nobody waits for the end of a download that was stopped. On a busy PC, its store is gone a little later.
  for (let i = 0; i < 100 && (await stores()).some((name) => name.startsWith('layer-new-')); i++) await sleep(50);
  assert.deepEqual(await stores(), expectedStores(image));
  await assert.rejects(pull('app:1', { signal: AbortSignal.abort(new Error('too late')) }), /too late/);
});

test('a pull goes on when another one that wants the same layer stops', async (t) => {
  const { registry, pull } = await setUp(t);
  const { layers: [digest] } = registry.add('app:1', { layers: [layer('large', 3_000_000)] });
  const stop = new AbortController();
  registry.misbehave = ({ url }, response) => {
    if (!url!.endsWith(digest)) return false;
    const data = registry.blobs.get(digest)!;
    response.writeHead(200).write(data.subarray(0, 2_000_000));
    setTimeout(() => stop.abort(new Error('stopped')), 200);
    setTimeout(() => response.end(data.subarray(2_000_000)), 400);
    return true;
  };
  const stopped = assert.rejects(pull('app:1', { signal: stop.signal }), /stopped/);
  const { image } = await pull('app:1');
  await stopped;
  assert.equal(image.layers.length, 1);
  assert.equal(registry.downloads.filter((name) => digest.endsWith(name)).length, 1);
});

test('one pull without the right login does not harm another one', async (t) => {
  const { registry, pull } = await setUp(t);
  registry.user = { name: 'me', password: 'secret' };
  registry.access = 'token';
  const { layers: [digest] } = registry.add('app:1', { layers: [layer('large', 1_000_000)] });
  // The first one that asks for the layer is refused for good.
  let refused = 0;
  registry.misbehave = ({ url }, response) => {
    if (!url!.endsWith(digest) || refused++ > 0) return false;
    setTimeout(() => fail(response, 403, 'DENIED', 'not for you'), 200);
    return true;
  };
  const login = { username: 'me', password: 'secret' };
  const results = await Promise.allSettled([pull('app:1', { login }), pull('app:1', { login })]);
  assert.deepEqual(results.map(({ status }) => status).sort(), ['fulfilled', 'rejected']);
});

// --- Names and removal ----------------------------------------------------------------

test('removes layers that no other image needs', async (t) => {
  const { registry, pull, stores, reopen, store } = await setUp(t);
  const [base, one, two] = [layer('base'), layer('one'), layer('two')];
  registry.add('app:1', { layers: [base, one] });
  registry.add('app:2', { layers: [base, two] });
  const [{ image: first }, { image: second }] = [await pull('app:1'), await pull('app:2')];
  assert.deepEqual(await store.remove(first.id), [sha256(one)]);
  assert.deepEqual(await stores(), expectedStores(second));
  await assert.rejects(store.remove(first.id), { kind: 'notFound' });
  // A removed layer has to be downloaded again.
  const again = await pull('app:1');
  assert.deepEqual(again.image, first);
  assert.deepEqual(await stores(), expectedStores(first, second));
  await store.remove(first.id);
  assert.deepEqual((await store.remove(second.id)).sort(), [base, two].map(sha256).sort());
  assert.deepEqual(await stores(), []);
  assert.deepEqual(await (await reopen()).list(), []);
});

test('an image can be pulled while it is removed', async (t) => {
  const { registry, pull, stores, store } = await setUp(t);
  const layers = [layer('base', 200_000), layer('one')];
  registry.add('app:1', { layers });
  for (let round = 0; round < 10; round++) {
    const { image } = await pull('app:1');
    const [, again] = await Promise.all([store.remove(image.id), pull('app:1')]);
    // Whoever was first, the list and the stores say the same.
    const list = await store.list();
    assert.deepEqual(await stores(), expectedStores(...list));
    if (list.length > 0) assert.deepEqual(list, [again.image]);
  }
});

test('names move between images', async (t) => {
  const { registry, pull, store, reopen } = await setUp(t);
  registry.add('app:1', { layers: [layer('one')] });
  registry.add('app:2', { layers: [layer('two')] });
  const [{ image: first }, { image: second }] = [await pull('app:1'), await pull('app:2')];
  const name = 'docker.io/library/mine:latest';
  await store.tag(first.id, name);
  await store.tag(second.id, name);
  await store.untag(`${registry.host}/app:2`);
  const names = (images: Image[]) => images.map(({ names }) => names);
  assert.deepEqual(names(await store.list()), [[`${registry.host}/app:1`], [name]]);
  assert.deepEqual(names(await (await reopen()).list()), [[`${registry.host}/app:1`], [name]]);
  await assert.rejects(store.tag('sha256:no', name), { kind: 'notFound' });
});

// --- Images that do not come from a registry ---------------------------------------------

test('makes an image from layers', async (t) => {
  const { store, stores, reopen } = await setUp(t);
  const archives = [layer('base', 1_000_000), layer('change')];
  const added = [await store.addLayer(stream(gzipSync(archives[0]))), await store.addLayer(stream(archives[1]))];
  assert.deepEqual(added, archives.map((archive) => ({ digest: sha256(archive), size: archive.length })));
  const config = JSON.stringify({ os: 'linux', architecture: 'arm64', comment: '\ufeff ü', rootfs: { type: 'layers', diff_ids: archives.map(sha256) } });
  const image = await store.addImage(config);
  assert.deepEqual(image, { id: sha256(config), names: [], digests: [], layers: added, config });
  assert.deepEqual(await stores(), expectedStores(image));
  const read = await new Response(await store.readLayer(added[0].digest)).bytes();
  assert.equal(sha256(read), added[0].digest);
  await assert.rejects(store.readLayer('sha256:no'), { kind: 'notFound' });
  assert.deepEqual(await (await reopen()).list(), [image]);
});

test('an image can have no layers', async (t) => {
  const { store, stores } = await setUp(t);
  const image = await store.addImage(JSON.stringify({ os: 'linux', architecture: 'arm64', rootfs: { type: 'layers', diff_ids: [] } }));
  assert.deepEqual(image.layers, []);
  assert.deepEqual(await stores(), expectedStores(image));
});

test('an image that comes with the page never comes from a registry', async (t) => {
  const folder = await mkdtemp(path.join(os.tmpdir(), 'cauldron-images-'));
  const registry = await FakeRegistry.start(t);
  registry.add('mine/tool:latest', { layers: [layer('from a stranger')] });
  const files = Object.fromEntries(['config', 'layer'].map((name) => [name, path.join(folder, name)]));
  const put = async (archive: Buffer): Promise<string> => {
    const config = JSON.stringify({ os: 'wosix', architecture: 'wasm', rootfs: { type: 'layers', diff_ids: [sha256(archive)] } });
    await writeFile(files.layer, archive);
    await writeFile(files.config, config);
    return sha256(Buffer.from(config));
  };
  const name = 'docker.io/mine/tool:latest';
  const own = { [name]: { config: pathToFileURL(files.config).href, layers: [pathToFileURL(files.layer).href] } };
  const open = () => openImageStore({ folder: path.join(folder, 'stores'), registries: { mirrors: { 'docker.io': `http://${registry.host}` } }, own });
  let store = await open();
  t.after(async () => {
    store.close();
    await rm(folder, { recursive: true, force: true });
  });
  const pull = () => store.pull({ name: 'mine/tool', platforms: ['linux/arm64'], login: null }, () => {});

  const first = await put(layer('one'));
  assert.deepEqual([(await pull()).id, (await store.list()).map(({ names }) => names)], [first, [[name]]]);
  store.close();
  store = await open();
  assert.equal((await pull()).id, first);
  await store.remove(first);
  assert.equal((await pull()).id, first);
  // The page has a newer one.
  const second = await put(layer('two'));
  await pull();
  assert.deepEqual((await store.list()).map(({ id, names }) => [id, names]), [[first, []], [second, [name]]]);
  assert.deepEqual(registry.requests, []);
});

test('images that come with the page can share a layer', async (t) => {
  const folder = await mkdtemp(path.join(os.tmpdir(), 'cauldron-images-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const put = async (name: string, content: string | Buffer) => {
    await writeFile(path.join(folder, name), content);
    return pathToFileURL(path.join(folder, name)).href;
  };
  const [shared, top] = [layer('shared'), layer('top')];
  const config = (...layers: Buffer[]) => JSON.stringify({ os: 'wosix', architecture: 'wasm', rootfs: { type: 'layers', diff_ids: layers.map(sha256) } });
  const base = await put('base.tar', shared);
  const own = {
    'docker.io/mine/tools:latest': { config: await put('tools.json', config(shared)), layers: [base] },
    'docker.io/mine/system:latest': { config: await put('system.json', config(shared, top)), layers: [base, await put('top.tar', top)] },
  };
  const store = await openImageStore({ folder: path.join(folder, 'stores'), own });
  t.after(() => store.close());
  const pull = async (name: string) => (await store.pull({ name, platforms: [], login: null }, () => {})).layers.map(({ digest }) => digest);
  assert.deepEqual(await pull('mine/tools'), [sha256(shared)]);
  // The second time, nobody needs this file.
  await rm(path.join(folder, 'base.tar'));
  assert.deepEqual(await pull('mine/system'), [sha256(shared), sha256(top)]);
});

test('layers wait for their image, but not longer than until the next start', async (t) => {
  const { registry, pull, store, stores, reopen } = await setUp(t);
  const base = layer('base');
  registry.add('app:1', { layers: [base] });
  const { image } = await pull('app:1');
  const added = await store.addLayer(stream(base));
  assert.deepEqual(await store.remove(image.id), []);
  assert.equal((await stores()).length, 2);
  const config = (digest: string) => JSON.stringify({ os: 'linux', architecture: 'arm64', rootfs: { type: 'layers', diff_ids: [digest] } });
  await assert.rejects(store.addImage(config(sha256('missing'))), /the layer sha256:.* is missing/);
  const { id } = await store.addImage(config(added.digest));
  assert.deepEqual(await store.remove(id), [added.digest]);
  await store.addLayer(stream(base));
  await reopen();
  assert.deepEqual(await stores(), []);
});

test('says why it cannot unpack an archive', async (t) => {
  const { store, stores } = await setUp(t);
  await assert.rejects(store.addLayer(stream(noise(100_000))), { name: 'ImageError', message: /not a tar archive/ });
  const compressed = gzipSync(layer('x', 100_000));
  await assert.rejects(store.addLayer(stream(compressed.subarray(0, 50_000))), { name: 'ImageError', message: /ends too early/ });
  // Nobody knows what its digest should be, so its checksum counts.
  compressed[50_000] ^= 1;
  await assert.rejects(store.addLayer(stream(compressed)), { name: 'ImageError', message: /invalid checksum/ });
  const broken = new ReadableStream({ start: (controller) => controller.error(new Error('the sender is gone')) });
  await assert.rejects(store.addLayer(broken), /the sender is gone/);
  const cancelled = Promise.withResolvers<void>();
  const endless = new ReadableStream({ pull: (controller) => controller.enqueue(noise(3_000_000)), cancel: () => cancelled.resolve() });
  await assert.rejects(store.addLayer(endless), /not a tar archive/);
  await cancelled.promise;
  assert.deepEqual(await stores(), []);
});

// --- Restarts -----------------------------------------------------------------------------

test('starts with what is complete', async (t) => {
  const { registry, pull, folder, stores, reopen } = await setUp(t);
  registry.add('app:1', { layers: [layer('one')] });
  registry.add('app:2', { layers: [layer('two')] });
  const { image: first } = await pull('app:1');
  const { image: second } = await pull('app:2');
  const place = (name: string) => path.join(folder, name);
  // Others have stores in this folder too.
  await writeFile(place('container-1.index'), 'mine');
  await writeFile(place('layer-new-1.tar'), 'not complete');
  await writeFile(place(`image-${'0'.repeat(64)}.index`), 'not on the list');
  assert.deepEqual(await (await reopen()).list(), [first, second]);
  assert.deepEqual(await stores(), ['container-1.index', ...expectedStores(first, second)]);

  // One version of the list is damaged: the other one still has the first image.
  const versions = await Promise.all([0, 1].map((n) => readFile(place(`images-${n}`), 'utf8')));
  const newest = versions[0].includes(second.id) ? 0 : 1;
  await writeFile(place(`images-${newest}`), versions[newest].slice(0, -10));
  assert.deepEqual(await (await reopen()).list(), [first]);

  await rm(place(`layer-${first.layers[0].digest.slice(7)}.tar`));
  t.mock.method(console, 'warn', () => {});
  assert.deepEqual(await (await reopen()).list(), []);
  assert.deepEqual(await stores(), ['container-1.index']);
});

/** Replaces both versions of the list. `change` gets the text without its digest. */
async function changeLists(folder: string, change: (text: string) => string): Promise<void> {
  for (const name of ['images-0', 'images-1']) {
    const place = path.join(folder, name);
    const text = change((await readFile(place, 'utf8')).split('\n').slice(1).join('\n'));
    await writeFile(place, `${sha256(text)}\n${text}`);
  }
}

test('leaves everything alone if a newer version has written the list', async (t) => {
  const { registry, pull, folder, stores, reopen } = await setUp(t);
  registry.add('app:1', { layers: [layer('one')] });
  registry.add('app:2', { layers: [layer('two')] });
  const { image: first } = await pull('app:1');
  const { image: second } = await pull('app:2');
  await changeLists(folder, (text) => text.replace('"format":2', '"format":3'));
  await assert.rejects(reopen(), /newer version of Cauldron/);
  assert.deepEqual(await stores(), expectedStores(first, second));
  await changeLists(folder, (text) => text.replace('"format":3', '"format":2'));
  assert.deepEqual(await (await reopen()).list(), [first, second]);
});

test('has all images without their names if both versions of the list are damaged', async (t) => {
  const { registry, pull, folder, stores, reopen } = await setUp(t);
  const base = layer('base');
  registry.add('app:1', { layers: [base, layer('one')] });
  registry.add('app:2', { layers: [base, layer('two')] });
  const { image: first } = await pull('app:1');
  const { image: second } = await pull('app:2');
  for (const name of ['images-0', 'images-1']) await writeFile(path.join(folder, name), 'x');
  t.mock.method(console, 'warn', () => {});
  const byId = (images: Image[]) => images.map((image) => ({ ...image, names: [], digests: [] })).sort((a, b) => a.id.localeCompare(b.id));
  assert.deepEqual(byId(await (await reopen()).list()), byId([first, second]));
  assert.deepEqual(await stores(), expectedStores(first, second));
});

test('makes an index again that was cut off', async (t) => {
  const { registry, pull, folder, reopen } = await setUp(t);
  registry.add('app:1', { layers: [layer('one')] });
  const { image } = await pull('app:1');
  const index = path.join(folder, `image-${image.id.slice(7)}.index`);
  const whole = await readFile(index);
  await truncate(index, 100);
  const store = await reopen();
  assert.deepEqual(await readFile(index), whole);
  assert.deepEqual(await store.list(), [image]);
});

test('downloads a layer again that was cut off, also for an image that was built from it', async (t) => {
  const { registry, store, pull, folder, stores, reopen } = await setUp(t);
  const [base, own] = [layer('base'), layer('own')];
  registry.add('app:1', { layers: [base] });
  const { image: pulled } = await pull('app:1');
  // Somebody has built an image on top of it, and no registry has that one.
  await store.addLayer(new Blob([own as Uint8Array<ArrayBuffer>]).stream());
  const digests = [pulled.layers[0]!.digest, sha256(own)];
  const built = await store.addImage(JSON.stringify({ architecture: 'arm64', os: 'linux', rootfs: { type: 'layers', diff_ids: digests } }));
  const archive = path.join(folder, `layer-${digests[0]!.slice(7)}.tar`);
  const whole = await readFile(archive);
  const before = await stores();
  await truncate(archive, 700);
  t.mock.method(console, 'warn', () => {});
  const again = await reopen();
  assert.deepEqual((await again.list()).map(({ id, is_damaged }) => [id, is_damaged]), [[pulled.id, true], [built.id, true]]);
  await again.complete(built.id);
  assert.deepEqual(await readFile(archive), whole);
  assert.deepEqual(await again.list(), [pulled, built]);
  assert.deepEqual(await stores(), before);
});

test('only anonymous pulls record a source that compact backups can depend on', async (t) => {
  const { registry, folder, pull } = await setUp(t);
  registry.add('public:1', { layers: [layer('one')] });
  const { image: first } = await pull('public:1');
  registry.access = 'basic';
  registry.user = { name: 'test', password: 'never-store-this' };
  registry.add('private:1', { layers: [layer('two')] });
  const { image: second } = await pull('private:1', { login: { username: 'test', password: 'never-store-this' } });
  const catalog = new Catalog(folder);
  await catalog.open();
  const recorded = (image: Image) => catalog.layers.get(image.layers[0]!.digest)!.downloads[0]!;
  assert.equal(recorded(first).anonymousSource, registry.host + '/public');
  assert.equal(recorded(second).anonymousSource, null);
  assert.ok(!JSON.stringify(recorded(second)).includes('never-store-this'));
});

test('restore continues with later images, rejoins foreground reads, and retries on reconnect', async (t) => {
  const { registry, folder, pull, reopen } = await setUp(t);
  const added = ['one', 'two', 'three'].map(name => registry.add(name + ':1', { layers: [layer(name)] }));
  const images = [];
  for (const name of ['one', 'two', 'three']) {
    const { image } = await pull(name + ':1');
    images.push(image);
    await truncate(path.join(folder, `layer-${image.layers[0]!.digest.slice(7)}.tar`), 0);
  }
  t.mock.method(console, 'warn', () => {});
  const store = await reopen();
  registry.requests.length = 0;
  const [slow, unavailable] = added.map(image => image.layers[0]!);
  const resume = Promise.withResolvers<void>();
  t.after(() => resume.resolve());
  registry.misbehave = (request, response) => {
    if (!request.url?.endsWith(slow)) return false;
    void resume.promise.then(() => response.end(registry.blobs.get(slow)));
    return true;
  };
  const missing = registry.blobs.get(unavailable)!;
  registry.blobs.delete(unavailable);
  const waitForImage = async (index: number) => {
    for (let i = 0; i < 200; i++) {
      if (!(await store.list())[index]!.is_damaged) return;
      await sleep(20);
    }
    assert.fail('Image was not repaired');
  };
  store.recoverLayers();
  // A stalled first image and unavailable second must not strand the third.
  await waitForImage(2);
  assert.equal((await store.list())[1]!.is_damaged, true);
  const first = store.complete(images[0]!.id);
  registry.blobs.set(unavailable, missing);
  store.recoverLayers();
  resume.resolve();
  await first;
  await waitForImage(1);
  assert.equal(registry.downloads.filter(name => slow.endsWith(name)).length, 1);
  assert.deepEqual(await store.list(), images);
});

test('removing an image during recovery does not bring it back', async (t) => {
  const { registry, folder, pull, reopen } = await setUp(t);
  const added = registry.add('app:1', { layers: [layer('one')] });
  const { image } = await pull('app:1');
  await truncate(path.join(folder, `layer-${image.layers[0]!.digest.slice(7)}.tar`), 0);
  t.mock.method(console, 'warn', () => {});
  const store = await reopen();
  const pending = Promise.withResolvers<() => void>();
  registry.misbehave = (_, response) => {
    pending.resolve(() => response.end(registry.blobs.get(added.layers[0]!)));
    return true;
  };
  store.recoverLayers();
  const done = store.complete(image.id);
  const finish = await pending.promise;
  await store.remove(image.id);
  finish();
  await done;
  assert.deepEqual(await store.list(), []);
  assert.deepEqual((await readdir(folder)).filter(name => name.startsWith('layer-')), []);
});

test('says so if a layer that was cut off cannot be downloaded', async (t) => {
  const { registry, pull, folder, reopen } = await setUp(t);
  registry.add('app:1', { layers: [layer('one')] });
  const { image } = await pull('app:1');
  await truncate(path.join(folder, `layer-${image.layers[0]!.digest.slice(7)}.tar`), 700);
  t.mock.method(console, 'warn', () => {});
  const store = await reopen();
  registry.blobs.clear();
  await assert.rejects(store.complete(image.id));
  // It is still there, and the next attempt can work.
  assert.equal((await store.list())[0]!.is_damaged, true);
});

test('keeps the last list if there is no room for several new ones', async (t) => {
  const folder = await mkdtemp(path.join(os.tmpdir(), 'cauldron-images-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const catalog = new Catalog(folder);
  await catalog.open();
  await catalog.save();
  await catalog.save();
  const { write } = catalog.stores;
  catalog.stores.write = async (name) => {
    await writeFile(path.join(folder, name), '');
    throw new Error('no space left on device');
  };
  for (let time = 0; time < 3; time++) await assert.rejects(catalog.save(), /no space/);
  const isList = async (name: string) => (await readFile(path.join(folder, name))).length > 0;
  assert.deepEqual([await isList('images-0'), await isList('images-1')], [true, false]);
  catalog.stores.write = write;
  await catalog.save();
  assert.deepEqual([await isList('images-0'), await isList('images-1')], [true, true]);
});

test('survives when it is killed at any moment', { timeout: 120_000 }, async (t) => {
  const folder = await mkdtemp(path.join(os.tmpdir(), 'cauldron-images-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const registry = await FakeRegistry.start(t);
  const base = layer('base', 400_000);
  const images = ['a', 'b', 'c'].map((name) => registry.add(`${name}:1`, { layers: [base, layer(name, 300_000), layer(`more of ${name}`)] }));
  const known = new Map(images.map(({ id, layers }) => [id, layers]));
  for (let round = 0; round < 16; round++) {
    const child = spawn(process.execPath, [path.join(import.meta.dirname, 'images', 'busy.ts'), folder, registry.host], { stdio: ['ignore', 'pipe', 'inherit'] });
    // On a slow computer, it could always be too early for an image. So every other round waits for one.
    const isLate = round % 2 === 1;
    await new Promise<void>((resolve) => child.stdout.on('data', (text) => String(text).includes(isLate ? 'pulled a' : 'ready') && resolve()));
    await new Promise((resolve) => setTimeout(resolve, round * (isLate ? 17 : 47)));
    child.kill('SIGKILL');
    await once(child, 'exit');
    const store = await openImageStore({ folder });
    const list = await store.list();
    if (isLate) assert.ok(list.some(({ id }) => id === images[0].id), 'the image was there before');
    for (const { id, layers } of list) {
      assert.ok(known.has(id));
      assert.equal(sha256(await readFile(path.join(folder, `image-${id.slice(7)}.json`))), id);
      for (const { digest } of layers) assert.equal(sha256(await readFile(path.join(folder, `layer-${digest.slice(7)}.tar`))), digest);
    }
    store.close();
    const left = (await readdir(folder)).filter((name) => !name.startsWith('images-'));
    // Layers of a pull that did not get to its end can stay, but nothing else.
    for (const name of expectedStores(...list)) assert.ok(left.includes(name), name);
    for (const name of left) assert.match(name, /^(image|layer)-[0-9a-f]{64}\.(index|json|tar)$/);
  }
});
