import assert from 'node:assert/strict';
import { createServer, type RequestListener } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';
import { gzipSync } from 'node:zlib';
import { download } from '../src/download.ts';

const DATE = 'Wed, 21 Oct 2015 07:28:00 GMT';
const answer: RequestListener = ({ url, method }, response) => {
  if (url === '/moved') return void response.writeHead(302, { location: '/file' }).end();
  if (url === '/file') response.writeHead(200, { etag: 'W/"1"', 'last-modified': DATE });
  else if (url === '/packed') response.writeHead(200, { 'content-encoding': 'gzip' });
  else if (url === '/broken') return void response.writeHead(200, { 'content-length': 100 }).write('part', () => response.destroy());
  else return void response.writeHead(404).end('Not here');
  response.end(method === 'HEAD' ? '' : url === '/packed' ? gzipSync('x'.repeat(1000)) : 'hello');
};
const server = createServer(answer);
let origin = '';
before(async () => {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => server.close());

const allowed = { allowAllLocal: true };
const get = async (path: string, method: 'GET' | 'HEAD' = 'GET') => {
  const { data, ...about } = await download(`${origin}${path}`, method, undefined, allowed);
  return { ...about, text: await new Response(data).text() };
};

test('fetches a file with what the server says about it', async () => {
  const file = { status: 200, etag: '"1"', modified: Date.parse(DATE), size: 5, text: 'hello' };
  assert.deepEqual(await get('/file'), file);
  assert.deepEqual(await get('/moved'), file);
  assert.deepEqual(await get('/file', 'HEAD'), { ...file, size: 0, text: '' });
});

test('counts the bytes after unpacking', async () => {
  assert.deepEqual(await get('/packed'), { status: 200, etag: null, modified: null, size: 1000, text: 'x'.repeat(1000) });
});

test('says why there is no file', async () => {
  assert.deepEqual(await get('/nothing'), { status: 404, etag: null, modified: null, size: 0, text: '' });
  await assert.rejects(get('/broken'), /^RuntimeError: cannot download http:\/\/127\.0\.0\.1:\d+\/broken: /);
  await assert.rejects(download('http://', 'GET'), { message: 'cannot download http://: this is not a valid address' });
});

test('does not reach the network of the user', async () => {
  for (const url of [`${origin}/file`, 'http://localhost/x', 'http://192.168.1.1/x', 'http://[::1]/x', 'http://2130706433/x']) {
    await assert.rejects(download(url, 'GET'), / is on this PC or in a private network$/, url);
  }
});

test('stops', async () => {
  await assert.rejects(download(`${origin}/file`, 'GET', AbortSignal.abort(new Error('enough')), allowed), { message: 'enough' });
});
