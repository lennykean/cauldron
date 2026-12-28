// The page's files, and who may use the server.
import assert from 'node:assert/strict';
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { brotliDecompressSync, gunzipSync, zstdDecompressSync } from 'node:zlib';
import { hasHash } from '../files.ts';
import { describeRoom } from '../free-space.ts';
import { assertSame, request, start, temporaryFolder } from './helpers.ts';

const PAGE = '<!doctype html><title>Cauldron</title>';
/** Compresses well, like real modules. */
const MODULE = Buffer.from(Array.from({ length: 200_000 }, (_, i) => (i >> 5) & 255));

async function setUp(t: TestContext) {
  const outer = await temporaryFolder(t);
  const folder = path.join(outer, 'dist');
  await mkdir(path.join(folder, 'assets'), { recursive: true });
  await writeFile(path.join(outer, 'secret.txt'), 'secret');
  await writeFile(path.join(folder, 'index.html'), PAGE);
  await mkdir(path.join(folder, 'editor'));
  await writeFile(path.join(folder, 'editor', 'page.html'), PAGE);
  await writeFile(path.join(folder, '.env'), 'secret');
  await writeFile(path.join(folder, 'assets', 'kernel-B7mPqX2k.wasm'), MODULE);
  await writeFile(path.join(folder, 'assets', 'emulator-threaded.wasm'), MODULE);
  await symlink(path.join(outer, 'secret.txt'), path.join(folder, 'link.txt'));
  const server = await start(t, { folder });
  return { server, get: (place: string, headers = {}) => request(`${server.origin}${place}`, { headers }) };
}

test('the page is isolated, so that shared memory works', async (t) => {
  const { get } = await setUp(t);
  const { status, headers, body } = await get('/');
  assert.equal(status, 200);
  assert.equal(body.toString(), PAGE);
  assert.equal(headers['content-type'], 'text/html; charset=utf-8');
  assert.equal(headers['cross-origin-opener-policy'], 'same-origin');
  assert.equal(headers['cross-origin-embedder-policy'], 'credentialless');
  assert.equal(headers['permissions-policy'], 'focus-without-user-activation=(self)');
  // Frames for code of others have the origin `null`, and load files from here.
  assert.equal(headers['cross-origin-resource-policy'], 'cross-origin');
  assert.equal(headers['access-control-allow-origin'], '*');
  assert.equal(headers['cache-control'], 'no-cache');
  // Workers need these headers too.
  assert.equal((await get('/assets/kernel-B7mPqX2k.wasm')).headers['cross-origin-embedder-policy'], 'credentialless');
});

test('files are kept as long as they are right', async (t) => {
  const { get } = await setUp(t);
  const hashed = await get('/assets/kernel-B7mPqX2k.wasm');
  assert.equal(hashed.headers['cache-control'], 'public, max-age=31536000, immutable');
  const plain = await get('/assets/emulator-threaded.wasm');
  assert.equal(plain.headers['cache-control'], 'no-cache');
  const again = await get('/assets/emulator-threaded.wasm', { 'if-none-match': plain.headers.etag });
  assert.equal(again.status, 304);
  assert.equal(again.body.length, 0);

  for (const name of ['assets/index-B7mPqX2k.js', 'assets/deep/a.B7mPqX2k.css', 'assets/index-_7mP-X2k.js']) assert.ok(hasHash(name), name);
  for (const name of ['index.html', 'index-B7mPqX2k.js', 'assets/emulator-threaded.wasm', 'assets/logo.svg']) assert.ok(!hasHash(name), name);
});

test('the page can drop broken copies of files, and nothing that people have saved', async (t) => {
  const { get } = await setUp(t);
  const { status, headers } = await get('/fresh-files');
  assert.equal(status, 204);
  assert.equal(headers['clear-site-data'], '"cache"');
});

test('only the page itself hears that the disk is almost full', async (t) => {
  const { get } = await setUp(t);
  const { status, body } = await get('/room-on-disk', { 'sec-fetch-site': 'same-origin' });
  assert.equal(status, 200);
  const { lessThan, deletesBelow } = JSON.parse(body.toString());
  assert.ok(lessThan === null || lessThan >= deletesBelow);
  assert.ok(deletesBelow > 0 && deletesBelow <= 2e9);
  // Previews and webviews are other names on the same site.
  for (const headers of [{ 'sec-fetch-site': 'same-site' }, { 'sec-fetch-site': 'cross-site' }, { origin: 'https://example.com' }, { origin: 'null' }]) {
    assert.equal((await get('/room-on-disk', headers)).status, 403);
  }
});

test('how much is free is only said when it matters', () => {
  const large = (free: number) => describeRoom({ free, size: 500e9 }).lessThan;
  assert.deepEqual([1.9e9, 2.1e9, 3.1e9, 4.1e9].map(large), [2e9, 3e9, 4e9, null]);
  assert.deepEqual(describeRoom({ free: 0.7e9, size: 6e9 }), { lessThan: 0.9e9, deletesBelow: 0.6e9 });
});

test('wasm is compressed on the way', async (t) => {
  const { get } = await setUp(t);
  const file = '/assets/kernel-B7mPqX2k.wasm';
  const plain = await get(file);
  assert.equal(plain.headers['content-type'], 'application/wasm');
  assert.equal(plain.headers['content-encoding'], undefined);
  assert.equal(plain.headers['content-length'], `${MODULE.length}`);
  for (const [accepted, coding, unpack] of [
    ['gzip, deflate, br, zstd', 'zstd', zstdDecompressSync],
    ['gzip, deflate, br', 'br', brotliDecompressSync],
    ['gzip, zstd;q=0', 'gzip', gunzipSync],
  ] as const) {
    const packed = await get(file, { 'accept-encoding': accepted });
    assert.equal(packed.headers['content-encoding'], coding);
    assert.ok(packed.body.length < MODULE.length / 10, `${coding}: ${packed.body.length} bytes`);
    assertSame(unpack(packed.body), MODULE);
  }
});

test('parts of a file can be read', async (t) => {
  const { get } = await setUp(t);
  const file = '/assets/kernel-B7mPqX2k.wasm';
  for (const [range, from, to] of [['bytes=100-199', 100, 200], ['bytes=199990-', 199_990, 200_000], ['bytes=-10', 199_990, 200_000]] as const) {
    const part = await get(file, { range, 'accept-encoding': 'zstd' });
    assert.equal(part.status, 206);
    assert.equal(part.headers['content-range'], `bytes ${from}-${to - 1}/200000`);
    assertSame(part.body, MODULE.subarray(from, to));
  }
  assert.equal((await get(file, { range: 'bytes=200000-' })).status, 416);
});

test('only files of the page are served', async (t) => {
  const { get, server } = await setUp(t);
  for (const place of ['/missing', '/.env', '/link.txt', '/../secret.txt', '/%2e%2e/secret.txt', '/..%2fsecret.txt', '/%00', '/assets', '/%']) {
    const { status, body } = await get(place);
    assert.equal(status, 404, place);
    assert.doesNotMatch(body.toString(), /secret(?!\.txt)/);
  }
  assert.equal((await request(server.origin, { method: 'POST' })).status, 405);
});

test('everybody ends up at the same name, because storage belongs to a name', async (t) => {
  const { server, get } = await setUp(t);
  const visit = { 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' };
  for (const name of ['localhost', '127.0.0.1', '[::1]']) {
    const { status, headers } = await request(`http://${name}:${server.port}/?x=1`, { headers: visit });
    assert.equal(status, 307, name);
    assert.equal(headers.location, `http://cauldron.localhost:${server.port}/?x=1`);
  }
  assert.equal((await get('/', visit)).status, 200);
  // Tests and tools that name 127.0.0.1 get their file.
  assert.equal((await request(`http://127.0.0.1:${server.port}/`)).status, 200);
});

test('a domain that somebody has pointed at 127.0.0.1 gets nothing', async (t) => {
  const { get, server } = await setUp(t);
  for (const host of [`evil.example:${server.port}`, 'cauldron.localhost', 'cauldron.localhost:1', `cauldron.localhost.evil.example:${server.port}`]) {
    assert.equal((await get('/', { host })).status, 403, host);
  }
});

test('webviews have names of their own, for the files of the editor', async (t) => {
  const { get, server } = await setUp(t);
  const ask = (path: string, name = 'webview-0abc') => get(path, { host: `${name}.cauldron.localhost:${server.port}`, 'sec-fetch-site': 'same-origin' });
  const { status, headers } = await ask('/editor/page.html');
  assert.equal(status, 200);
  assert.equal(headers['content-security-policy'], `frame-ancestors 'self' http://cauldron.localhost:${server.port}`);
  // Neither the page nor images. What runs there can come from anybody.
  for (const path of ['/', '/index.html', '/registry/docker.io/v2/library/alpine/manifests/latest']) assert.equal((await ask(path)).status, 404, path);
  assert.equal((await ask('/editor/page.html', 'webview-')).status, 403);
  // The machine has to know which view shows a preview. See docs/networking.md.
  assert.equal(headers['referrer-policy'], 'strict-origin');
  assert.equal((await ask('/editor/page.html', 'other-0abc')).status, 403);
});

test('another page can only use the registry proxy if it was named', async (t) => {
  const server = await start(t, { origins: ['http://localhost:5173'] });
  const ask = (origin: string, method = 'OPTIONS') => request(`${server.origin}/registry/docker.io/v2/`, { method, headers: { origin } });
  const known = await ask('http://localhost:5173');
  assert.equal(known.status, 204);
  assert.equal(known.headers['access-control-allow-origin'], 'http://localhost:5173');
  assert.equal(known.headers['access-control-allow-methods'], 'GET, HEAD, POST, PUT');
  assert.equal(known.headers['access-control-allow-headers'], 'authorization, accept, content-type, content-encoding, git-protocol');
  const own = await ask(server.origin);
  assert.equal(own.status, 204);
  assert.equal(own.headers['access-control-allow-origin'], undefined);
  // Previews and webviews are the same site, but they run the code of others.
  for (const origin of ['http://localhost:5174', 'null', ...['8080', 'webview-0abc'].map((name) => `http://${name}.cauldron.localhost:${server.port}`)]) {
    for (const method of ['OPTIONS', 'GET', 'POST', 'PUT']) assert.equal((await ask(origin, method)).status, 403, `${method} from ${origin}`);
  }
});

test('names for previews only have what brings an app into the browser', async (t) => {
  const { server } = await setUp(t);
  const visit = (name: string, place: string, headers = {}) =>
    request(`http://127.0.0.1:${server.port}${place}`, { headers: { host: `${name}:${server.port}`, ...headers } });
  const preview = '8080.cauldron.localhost';
  const page = await visit(preview, '/login?next=/', { 'sec-fetch-mode': 'navigate' });
  assert.equal(page.status, 200);
  assert.match(page.body.toString(), /\/\.cauldron\/boot\.js/);
  const worker = await visit(preview, '/', { 'service-worker': 'script' });
  assert.match(String(worker.headers['content-type']), /javascript/);
  // An app cannot install a service worker of its own, which would take the place of ours.
  assert.equal((await visit(preview, '/sw.js', { 'service-worker': 'script' })).status, 404);
  assert.equal((await visit(preview, '/registry/docker.io/v2/')).status, 503);
  assert.ok(!(await visit(preview, '/index.html')).body.includes(PAGE));
  for (const name of ['app.cauldron.localhost', '1.2.cauldron.localhost', '99999999.cauldron.localhost.example.com']) {
    assert.equal((await visit(name, '/')).status, 403, name);
  }
});

test('the page only takes the development proxy that this server has started', async (t) => {
  const proxy = 'http://127.0.0.1:23750/#abc';
  const ask = async (options: { proxy?: string }, address: string) => {
    const { port } = await start(t, options);
    const { status, body } = await request(`http://127.0.0.1:${port}/development-proxy?${new URLSearchParams({ address })}`, { headers: { host: `cauldron.localhost:${port}` } });
    assert.equal(body.length, 0);
    return status;
  };
  assert.equal(await ask({ proxy }, proxy), 204);
  for (const other of ['http://127.0.0.1:23750/#abd', 'http://127.0.0.1:23751/#abc', '']) assert.equal(await ask({ proxy }, other), 404);
  assert.equal(await ask({}, proxy), 404);
  assert.equal(await ask({}, ''), 404);
});
