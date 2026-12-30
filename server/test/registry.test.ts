// The registry proxy, with a registry that behaves like Docker Hub: tokens, a
// limit for manifests, and blobs that come from another server.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdir, readdir, utimes, writeFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { assertSame, listen, request, sha256, start, temporaryFolder } from './helpers.ts';

const ACCEPT = { accept: 'application/vnd.oci.image.index.v1+json' };

async function setUp(t: TestContext) {
  const blob = randomBytes(3_000_000);
  const manifest = JSON.stringify({ schemaVersion: 2, layers: [{ digest: sha256(blob) }] });
  const log: string[] = [];
  const state = {
    blob,
    manifest,
    log,
    isDown: false,
    /** How many bytes of the blob each download sends before it breaks off. */
    breaks: [] as number[],
    /** Whether a download can begin in the middle. */
    hasRanges: true,
    tokens: new Set(['for-everybody', 'for-alice']),
  };

  const storage = await listen(t, (incoming, response) => {
    log.push(`storage ${incoming.headers.authorization ?? 'without a login'} ${incoming.headers.range ?? ''}`.trim());
    const from = state.hasRanges ? Number(/bytes=(\d+)-/.exec(incoming.headers.range ?? '')?.[1] ?? 0) : 0;
    response.writeHead(from ? 206 : 200, { 'content-length': blob.length - from });
    const length = state.breaks.shift();
    if (length === undefined) response.end(state.blob.subarray(from));
    else response.write(state.blob.subarray(from, from + length), () => setTimeout(() => response.destroy(), 20));
  });

  const registry = await listen(t, (incoming: IncomingMessage, response: ServerResponse) => {
    const { method, url, headers } = incoming;
    log.push(`${method} ${url!.replace(/\?.*/, '')}`);
    if (state.isDown) return void response.writeHead(429).end();
    if (url!.startsWith('/token')) {
      const isAlice = headers.authorization === `Basic ${btoa('alice:secret')}`;
      log.push(new URL(url!, 'http://x').search);
      return void response.end(JSON.stringify({ token: isAlice ? 'for-alice' : 'for-everybody', expires_in: 300 }));
    }
    const token = headers.authorization?.replace('Bearer ', '') ?? '';
    const isPrivate = url!.includes('private');
    if (!state.tokens.has(token) || (isPrivate && token !== 'for-alice')) {
      const challenge = `Bearer realm="${registry}/token",service="test",scope="repository:some/image:pull"`;
      return void response.writeHead(401, { 'www-authenticate': challenge }).end('{"errors":[]}');
    }
    if (url!.includes('/manifests/')) {
      response.writeHead(200, { 'content-type': 'application/vnd.oci.image.manifest.v1+json', 'docker-content-digest': sha256(manifest) });
      return void response.end(method === 'HEAD' ? undefined : manifest);
    }
    if (url!.endsWith(sha256(blob))) return void response.writeHead(307, { location: `${storage}/there` }).end();
    response.writeHead(404, { 'content-type': 'application/json' }).end('{"errors":[{"message":"unknown"}]}');
  });

  const cache = await temporaryFolder(t);
  const options = { cache, mirrors: { 'docker.io': registry }, allow: ['127.0.0.1'] };
  const server = await start(t, options);
  const base = `${server.origin}/registry/registry-1.docker.io`;
  return { ...state, state, options, server, base, blobUrl: `${base}/v2/some/image/blobs/${sha256(blob)}` };
}

test('an image needs no login, and the second pull comes from the disk', async (t) => {
  const { base, blobUrl, blob, manifest, log } = await setUp(t);
  const first = await request(`${base}/v2/some/image/manifests/latest`, { headers: ACCEPT });
  assert.equal(first.status, 200);
  assert.equal(first.body.toString(), manifest);
  assert.equal(first.headers['docker-content-digest'], sha256(manifest));
  assert.equal(first.headers['content-type'], 'application/vnd.oci.image.manifest.v1+json');
  assertSame((await request(blobUrl)).body, blob);
  assert.deepEqual(log, [
    'GET /v2/some/image/manifests/latest',
    'GET /token',
    '?service=test&scope=repository%3Asome%2Fimage%3Apull',
    'GET /v2/some/image/manifests/latest',
    `GET /v2/some/image/blobs/${sha256(blob)}`,
    // The storage service must not see the token.
    'storage without a login',
  ]);

  log.length = 0;
  assert.equal((await request(`${base}/v2/some/image/manifests/latest`, { headers: ACCEPT })).body.toString(), manifest);
  assert.equal((await request(`${base}/v2/some/image/manifests/${sha256(manifest)}`)).body.toString(), manifest);
  const again = await request(blobUrl);
  assertSame(again.body, blob);
  assert.equal(again.headers['x-cauldron-cache'], 'kept');
  assert.deepEqual(log, []);
});

test('a later server asks whether the tag has changed, and also works without the registry', async (t) => {
  const { base, options, state, manifest, log } = await setUp(t);
  await request(`${base}/v2/some/image/manifests/latest`, { headers: ACCEPT });
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 3_600_000 });
  const later = await start(t, options);
  const url = `${later.origin}/registry/docker.io/v2/some/image/manifests/latest`;
  log.length = 0;
  const current = await request(url, { headers: ACCEPT });
  assert.equal(current.headers['x-cauldron-cache'], 'current');
  assert.equal(log.filter((line) => line.startsWith('GET /v2')).length, 0, 'only HEAD, which does not count towards the limit');

  t.mock.timers.setTime(Date.now() + 3_600_000);
  state.isDown = true;
  const old = await request(url, { headers: ACCEPT });
  assert.equal(old.headers['x-cauldron-cache'], 'old');
  assert.equal(old.body.toString(), manifest);
});

test('a login passes through, with a place for tokens that the page can reach', async (t) => {
  const { base, manifest } = await setUp(t);
  const url = `${base}/v2/some/private/manifests/latest`;
  const refused = await request(url, { headers: ACCEPT });
  assert.equal(refused.status, 401);
  const realm = /realm="([^"]+)"/.exec(refused.headers['www-authenticate']!)![1]!;
  assert.equal(realm, `${base}/token`);
  assert.match(refused.headers['www-authenticate']!, /service="test",scope="repository:some\/image:pull"/);
  const answer = await request(`${realm}?service=test&scope=x`, { headers: { authorization: `Basic ${btoa('alice:secret')}` } });
  const { token } = JSON.parse(answer.body.toString()) as { token: string };
  assert.equal(token, 'for-alice');
  const accepted = await request(url, { headers: { ...ACCEPT, authorization: `Bearer ${token}` } });
  assert.equal(accepted.body.toString(), manifest);
});

test('what needs a login is there for nobody else afterwards', async (t) => {
  const { base, blob, server } = await setUp(t);
  const alice = { authorization: `Basic ${btoa('alice:secret')}`, origin: server.origin };
  const { token } = JSON.parse((await request(`${base}/token?scope=repository:private/image:pull`, { headers: alice })).body.toString());
  assert.equal(token, 'for-alice');
  const get = (path: string, headers: Record<string, string>) => request(`${base}/v2/private/image/${path}`, { headers: { ...ACCEPT, ...headers } });
  const paths = ['manifests/latest', `blobs/${sha256(blob)}`];
  for (const path of paths) assert.equal((await get(path, { authorization: `Bearer ${token}` })).status, 200, path);
  for (const path of paths) assert.equal((await get(path, {})).status, 401, path);
  // The token that everybody gets is good for the disk.
  const open = JSON.parse((await request(`${base}/token?scope=repository:some/image:pull`, { headers: { origin: server.origin } })).body.toString()).token;
  const pull = () => request(`${base}/v2/some/image/manifests/latest`, { headers: { ...ACCEPT, authorization: `Bearer ${open}` } });
  await pull();
  assert.equal((await pull()).headers['x-cauldron-cache'], 'kept');
});

test('a download that breaks off goes on where it stopped', async (t) => {
  const { blobUrl, blob, state, log } = await setUp(t);
  state.breaks = [1_000_000, 1_500_000];
  const answer = await request(blobUrl);
  assertSame(answer.body, blob);
  // What was on its way when the connection broke is lost, so the exact places differ.
  const starts = log.filter((line) => line.startsWith('storage')).map((line) => Number(/bytes=(\d+)-$/.exec(line)?.[1] ?? 0));
  assert.equal(starts.length, 3);
  assert.ok(0 < starts[1]! && starts[1]! < starts[2]!, `it went on at ${starts}`);
});

test('a download goes on when the registry can only start from the beginning', async (t) => {
  const { blobUrl, blob, state } = await setUp(t);
  state.hasRanges = false;
  state.breaks = [1_000_000, 500_000, 1_500_000];
  assertSame((await request(blobUrl)).body, blob);

  // The first part is wrong, and the whole blob that comes after that is right. Together they are not.
  const other = await setUp(t);
  other.state.hasRanges = false;
  other.state.breaks = [1_000_000];
  other.state.blob = randomBytes(other.blob.length);
  const refused = assert.rejects(request(other.blobUrl));
  while (!other.log.some((line) => line.startsWith('storage'))) await sleep(5);
  other.state.blob = other.blob;
  await refused;
  assertSame((await request(other.blobUrl)).body, other.blob);
});

test('several requests for the same blob share one download', async (t) => {
  const { blobUrl, blob, log } = await setUp(t);
  const answers = await Promise.all([request(blobUrl), request(blobUrl), request(blobUrl)]);
  for (const { body } of answers) assertSame(body, blob);
  assert.equal(log.filter((line) => line.startsWith('storage')).length, 1);
});

test('a blob with other contents than its digest is not kept and not complete', async (t) => {
  const { blobUrl, state, blob } = await setUp(t);
  state.blob = randomBytes(blob.length);
  await assert.rejects(request(blobUrl));
  state.blob = blob;
  assertSame((await request(blobUrl)).body, blob);
});

test('a new layer takes the place of old ones when there is no more room', async (t) => {
  const { blob, options } = await setUp(t);
  const server = await start(t, { ...options, cacheLimit: blob.length * 2 });
  // Not the folder that the new one gets, which has the beginning of its hash.
  const folder = path.join(options.cache, 'blobs', sha256(blob).startsWith('sha256:aa') ? 'bb' : 'aa');
  await mkdir(folder, { recursive: true });
  const age = async (name: string, days: number) => {
    const file = path.join(folder, name);
    await writeFile(file, blob);
    const then = new Date(Date.now() - days * 24 * 3600 * 1000);
    await utimes(file, then, then);
  };
  await age('old', 3);
  await age('newer', 2);
  await age('running.part', 0);
  await request(`${server.origin}/registry/docker.io/v2/some/image/blobs/${sha256(blob)}`);
  for (let i = 0; i < 100 && (await readdir(folder)).length > 1; i++) await sleep(50);
  assert.deepEqual(await readdir(folder), ['running.part']);
  const again = await request(`${server.origin}/registry/docker.io/v2/some/image/blobs/${sha256(blob)}`);
  assert.equal(again.headers['x-cauldron-cache'], 'kept');
});

test('errors of the registry pass through', async (t) => {
  const { base } = await setUp(t);
  const answer = await request(`${base}/v2/some/image/blobs/${sha256('something else')}`);
  assert.equal(answer.status, 404);
  assert.deepEqual(JSON.parse(answer.body.toString()), { errors: [{ message: 'unknown' }] });
});

test('a search goes to the registry itself, with nothing but the word', async (t) => {
  const asked: string[] = [];
  const found = '{"results":[{"name":"redis","description":"Fast","star_count":9,"is_official":true}]}';
  const registry = await listen(t, ({ url, headers }, response) => {
    asked.push(`${url} ${headers.authorization} ${headers.cookie}`);
    response.writeHead(200, { 'content-type': 'application/json' }).end(found);
  });
  const { origin } = await start(t, { cache: await temporaryFolder(t), registries: { 'registry.test': registry }, mirrors: { 'registry.test': 'http://127.0.0.1:1' }, allow: ['127.0.0.1'] });
  const search = (query: string) => request(`${origin}/registry/registry.test/v1/search?${query}`, { headers: { authorization: 'Basic abc', cookie: 'a=b' } });
  const answer = await search('q=re%26dis&n=5&x=1');
  assert.equal(answer.status, 200);
  assert.equal(String(answer.body), found);
  assert.deepEqual(asked, ['/v1/search?q=re%26dis&n=5 undefined undefined']);
  for (const wrong of ['', 'q=', 'q=a&n=0', 'q=a&n=101', `q=${'a'.repeat(201)}`]) assert.equal((await search(wrong)).status, 400, wrong);
  assert.equal(asked.length, 1);
});

test('it is not an open proxy', async (t) => {
  const { server, base } = await setUp(t);
  const statusOf = async (url: string, options?: Parameters<typeof request>[1]) => (await request(url, options)).status;
  const good = `${base}/v2/some/image/manifests/latest`;
  assert.equal(await statusOf(good, { headers: { 'sec-fetch-site': 'same-origin' } }), 200);
  // Another page, a preview, and somebody who opens the address in a tab.
  assert.equal(await statusOf(good, { headers: { 'sec-fetch-site': 'cross-site', origin: 'https://evil.example' } }), 403);
  assert.equal(await statusOf(good, { headers: { 'sec-fetch-site': 'same-site' } }), 403);
  assert.equal(await statusOf(good, { headers: { 'sec-fetch-site': 'none', 'sec-fetch-mode': 'navigate' } }), 403);
  assert.equal(await statusOf(good, { method: 'POST' }), 405);
  assert.equal(await statusOf(good, { method: 'DELETE' }), 405);
  assert.equal(await statusOf(good, { method: 'PUT', headers: { origin: 'https://evil.example' } }), 403);
  for (const path of ['/v2/../secret', '/anything', '/v2/some/image/manifests/a/b', '/v2/some/image/blobs/latest', '/v2/Some/image/tags/list']) {
    assert.equal(await statusOf(`${base}${path}`), 404, path);
  }
  const strict = await start(t);
  for (const host of ['127.0.0.1:1', 'localhost:1', '192.168.1.1', '169.254.169.254', '[::1]:1', 'a@b', '..']) {
    const status = await statusOf(`${strict.origin}/registry/${host}/v2/`);
    assert.ok([400, 403, 404].includes(status), `${host}: ${status}`);
  }
  assert.equal(await statusOf(`${server.origin}/registry/registry-1.docker.io/v2/`, { headers: { host: `evil.example:${server.port}` } }), 403);
});

/** A registry that only Alice can upload to. It keeps what it gets in `blobs`, and manifests in `tags`. */
async function setUpUploads(t: TestContext, { elsewhere = false, hasMirror = true } = {}) {
  const state = { log: [] as string[], blobs: new Map<string, Buffer>(), tags: new Map<string, string>(), refuseEarly: false };
  const { log, blobs, tags } = state;
  const alice = `Basic ${btoa('alice:secret')}`;
  const receive = async (incoming: IncomingMessage, response: ServerResponse) => {
    const body = Buffer.concat(await Array.fromAsync(incoming as AsyncIterable<Buffer>));
    const digest = new URL(incoming.url!, 'http://x').searchParams.get('digest') ?? sha256(body);
    log.push(`PUT ${body.length} bytes, ${incoming.headers['content-length']} announced, ${incoming.headers.authorization ? 'with' : 'without'} a login`);
    if (sha256(body) !== digest) return void response.writeHead(400).end('{"errors":[{"code":"DIGEST_INVALID"}]}');
    blobs.set(digest, body);
    response.writeHead(201, { 'docker-content-digest': digest }).end();
  };
  const storage = await listen(t, (incoming, response) => void receive(incoming, response));
  const registry = await listen(t, (incoming, response) => {
    const { method, url, headers } = incoming;
    if (headers.authorization !== alice) return void response.writeHead(401, { 'www-authenticate': 'Basic realm="test"' }).end();
    const { pathname, search, searchParams } = new URL(url!, 'http://x');
    if (method === 'POST') {
      log.push(`POST ${pathname}${search}`);
      if (searchParams.get('from') === 'library/base') return void response.writeHead(201).end();
      return void response.writeHead(202, { location: `${elsewhere ? storage : ''}/v2/mine/app/blobs/uploads/1?_state=abc` }).end();
    }
    if (method === 'HEAD') return void response.writeHead(blobs.has(pathname.split('/').at(-1)!) ? 200 : 404).end();
    if (method === 'GET') return void response.end(tags.get(pathname));
    if (state.refuseEarly) return void response.writeHead(413).end('{"errors":[{"message":"too large"}]}');
    if (!pathname.includes('/manifests/')) return void receive(incoming, response);
    void Array.fromAsync(incoming as AsyncIterable<Buffer>).then((parts) => {
      tags.set(pathname, Buffer.concat(parts).toString());
      response.writeHead(201).end();
    });
  });
  const name = registry.slice('http://'.length);
  const server = await start(t, { allow: ['127.0.0.1'], mirrors: hasMirror ? { [name]: 'http://127.0.0.1:1' } : {} });
  const base = `${server.origin}/registry/${name}`;
  const login = { authorization: alice, origin: server.origin };
  const send = (method: string, path: string, body?: string | Buffer, headers: Record<string, string> = login) =>
    request(path.startsWith('/registry/') ? `${server.origin}${path}` : `${base}${path}`, { method, headers, body });
  return { ...state, state, server, base, login, send };
}

for (const elsewhere of [false, true]) {
  test(`uploads go to the registry${elsewhere ? ', or where it wants to have them, without the login' : ' itself, and not to its mirror'}`, async (t) => {
    const { send, blobs, tags, log } = await setUpUploads(t, { elsewhere });
    const blob = randomBytes(5_000_000);
    const place = `/v2/mine/app/blobs/${sha256(blob)}`;
    assert.equal((await send('HEAD', place)).status, 404);
    const begun = await send('POST', '/v2/mine/app/blobs/uploads/');
    assert.equal(begun.status, 202);
    // The page learns nothing about the place, because it could not go there.
    assert.match(begun.headers.location!, /^\/registry\/127\.0\.0\.1:\d+\/upload\/[\da-f-]{36}$/);
    const answer = await send('PUT', `${begun.headers.location}?digest=${sha256(blob)}`, blob);
    assert.equal(answer.status, 201);
    assertSame(blobs.get(sha256(blob))!, blob);
    assert.equal((await send('HEAD', place)).status, 200);
    assert.equal((await send('PUT', '/v2/mine/app/manifests/1', '{"schemaVersion":2}')).status, 201);
    assert.equal(tags.get('/v2/mine/app/manifests/1'), '{"schemaVersion":2}');
    const { length } = blob;
    assert.deepEqual(log, ['POST /v2/mine/app/blobs/uploads/', `PUT ${length} bytes, ${length} announced, ${elsewhere ? 'without' : 'with'} a login`]);
  });
}

test('the registry itself checks a login, and not its mirror', async (t) => {
  const { send, server } = await setUpUploads(t);
  assert.equal((await send('GET', '/v2/')).status, 200);
  const refused = await send('GET', '/v2/', undefined, { authorization: `Basic ${btoa('alice:wrong')}`, origin: server.origin });
  assert.deepEqual([refused.status, refused.headers['www-authenticate']?.slice(0, 5)], [401, 'Basic']);
});

test('a registry can take over blobs, and refuse uploads', async (t) => {
  const { send, state, log, server } = await setUpUploads(t);
  const digest = sha256('a layer');
  const mounted = await send('POST', `/v2/mine/app/blobs/uploads/?mount=${digest}&from=library/base&more=x`);
  assert.equal(mounted.status, 201);
  assert.deepEqual(log, [`POST /v2/mine/app/blobs/uploads/?${new URLSearchParams({ mount: digest, from: 'library/base' })}`]);

  const refused = await send('POST', '/v2/mine/app/blobs/uploads/', undefined, { origin: server.origin });
  assert.deepEqual([refused.status, refused.headers['www-authenticate']?.slice(0, 5)], [401, 'Basic']);

  const { location } = (await send('POST', '/v2/mine/app/blobs/uploads/')).headers;
  const wrong = await send('PUT', `${location}?digest=${digest}`, 'another layer');
  assert.equal(wrong.status, 400);
  assert.match(wrong.body.toString(), /DIGEST_INVALID/);
  // An answer that comes before the end of the upload arrives as well.
  state.refuseEarly = true;
  const early = await send('PUT', `${location}?digest=${digest}`, randomBytes(20_000_000));
  assert.deepEqual([early.status, early.body.toString()], [413, '{"errors":[{"message":"too large"}]}']);

  assert.equal((await send('PUT', location!, 'no digest')).status, 400);
  assert.equal((await send('PUT', `/registry/127.0.0.1:1/upload/${location!.slice(-36)}?digest=${digest}`, 'x')).status, 404);
  assert.equal((await send('PUT', `/v2/mine/app/blobs/${digest}`, 'x')).status, 405);
});

test('after a push, the tag stands for the new image at once', async (t) => {
  const { send } = await setUpUploads(t, { hasMirror: false });
  for (const manifest of ['{"schemaVersion":2}', '{"schemaVersion":2,"layers":[]}']) {
    await send('PUT', '/v2/mine/app/manifests/1', manifest);
    for (const _ of [1, 2]) assert.equal((await send('GET', '/v2/mine/app/manifests/1')).body.toString(), manifest);
  }
});
