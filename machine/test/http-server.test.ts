// The HTTP server, against the clients of Node and of the `ws` package, and against raw sockets for
// what those would never do.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import net, { type AddressInfo } from 'node:net';
import { test, type TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { WebSocket } from 'ws';
import { serve, type ServerRequest, type Site } from '../src/http-server.ts';
import { valueOf } from '../src/http.ts';
import { connectionOf } from '../src/way-out-node.ts';

async function open(t: TestContext, site: Site): Promise<{ port: number; connections: () => number }> {
  let connections = 0;
  const server = net.createServer({ allowHalfOpen: true }, (socket) => {
    connections++;
    t.after(() => socket.destroy());
    void serve(connectionOf(socket), site);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  return { port: (server.address() as AddressInfo).port, connections: () => connections };
}

/** Sends bytes, and returns everything until the server ends the connection in some way. */
async function raw(port: number, text: string): Promise<string> {
  const socket = net.connect({ port, host: '127.0.0.1' });
  let answer = '';
  socket.on('data', (bytes) => (answer += bytes)).on('error', () => {});
  socket.write(text, 'latin1');
  await new Promise((resolve) => socket.once('close', resolve));
  return answer;
}

const echo = ({ method, target, headers, body }: ServerRequest) =>
  Response.json({ method, target, kind: valueOf(headers, 'content-type'), body: new TextDecoder().decode(body) });

test('answers many requests on one connection', async (t) => {
  const { port, connections } = await open(t, { answer: echo });
  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
  t.after(() => agent.destroy());
  for (const body of ['', 'one', 'ü'.repeat(100_000)]) {
    const request = http.request({ port, host: '127.0.0.1', agent, method: 'POST', path: '/a?b=c', headers: { 'content-type': 'text/plain' } });
    request.end(body);
    const [answer] = (await once(request, 'response')) as [http.IncomingMessage];
    assert.equal(answer.statusCode, 200);
    assert.deepEqual(JSON.parse(Buffer.concat(await answer.toArray()).toString()), { method: 'POST', target: '/a?b=c', kind: 'text/plain', body });
  }
  assert.equal(connections(), 1);
});

test('takes bodies in pieces, waits for "100 Continue", and answers old clients', async (t) => {
  const { port } = await open(t, { answer: echo });
  const inPieces = await raw(port, 'PUT /x HTTP/1.1\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n3\r\nabc\r\n2\r\nde\r\n0\r\n\r\n');
  assert.match(inPieces, /^HTTP\/1\.1 200 OK\r\n/);
  assert.match(inPieces, /"body":"abcde"/);
  const old = await raw(port, 'POST / HTTP/1.0\r\nContent-Length: 2\r\nExpect: 100-continue\r\n\r\nab');
  assert.match(old, /^HTTP\/1\.1 100 Continue\r\n\r\nHTTP\/1\.1 200 OK\r\n/);
  assert.match(old, /"body":"ab"/);
});

test('refuses what is not HTTP, and says what went wrong in an answer', async (t) => {
  const { port } = await open(t, { answer: () => { throw new Error('It is broken'); } });
  assert.match(await raw(port, 'hello\r\n\r\n'), /^HTTP\/1\.1 400 Bad Request\r\n/);
  assert.match(await raw(port, 'GET / HTTP/1.1\r\nContent-Length: 1, 2\r\n\r\n'), /^HTTP\/1\.1 400 /);
  const answer = await fetch(`http://127.0.0.1:${port}/`);
  assert.equal(answer.status, 500);
  assert.equal(await answer.text(), 'It is broken\n');
});

test('sends each piece of an answer at once, and hears when the client goes', async (t) => {
  let isCancelled = false;
  const { port } = await open(t, {
    answer: () => new Response(new ReadableStream<Uint8Array>({
      start: (controller) => controller.enqueue(new TextEncoder().encode('data: 1\n\n')),
      cancel: () => void (isCancelled = true),
    }), { headers: { 'content-type': 'text/event-stream' } }),
  });
  const gone = new AbortController();
  const { body } = await fetch(`http://127.0.0.1:${port}/`, { signal: gone.signal });
  const { value } = await body!.getReader().read();
  assert.equal(new TextDecoder().decode(value), 'data: 1\n\n');
  gone.abort();
  for (let i = 0; i < 100 && !isCancelled; i++) await sleep(20);
  assert.ok(isCancelled);
});

test('tells the site when nobody waits for an answer any more', async (t) => {
  const { promise, resolve } = Promise.withResolvers<AbortSignal>();
  const { port } = await open(t, {
    answer: ({ signal }) => new Promise((_, reject) => {
      resolve(signal);
      signal.addEventListener('abort', () => reject(new Error('Too late')));
    }),
  });
  const gone = new AbortController();
  const answer = fetch(`http://127.0.0.1:${port}/`, { signal: gone.signal }).catch(() => {});
  const signal = await promise;
  gone.abort();
  await answer;
  for (let i = 0; i < 100 && !signal.aborted; i++) await sleep(20);
  assert.ok(signal.aborted);
});

test('accepts WebSockets, and refuses them', async (t) => {
  const { port } = await open(t, {
    answer: echo,
    connect: ({ headers }) => valueOf(headers, 'x-key') !== 'right' ? null : (socket) => socket.listen({
      onMessage: async (data) => void (await socket.send(data)),
      onClose: () => {},
    }),
  });
  await assert.rejects(once(new WebSocket(`ws://127.0.0.1:${port}`), 'open'), /403/);

  const socket = new WebSocket(`ws://127.0.0.1:${port}`, ['mcp', 'other'], { headers: { 'x-key': 'right' } });
  await once(socket, 'open');
  assert.equal(socket.protocol, 'mcp');
  for (const size of [0, 1, 125, 126, 65535, 65536, 2_000_000]) {
    socket.send('ü'.repeat(size));
    const [answer] = await once(socket, 'message');
    assert.ok(String(answer) === 'ü'.repeat(size), `a text of ${size} characters came back changed`);
  }
  socket.ping('are you there?');
  const [pong] = await once(socket, 'pong');
  assert.equal(String(pong), 'are you there?');
  socket.close(4000, 'enough');
  const [code] = await once(socket, 'close');
  assert.equal(code, 4000);
});

test('ends a WebSocket whose client sends without a mask', async (t) => {
  const closed = Promise.withResolvers<number>();
  const { port } = await open(t, { answer: echo, connect: () => (socket) => socket.listen({ onMessage: () => assert.fail(), onClose: closed.resolve }) });
  const answer = await raw(port, `GET / HTTP/1.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n\x81\x02hi`);
  assert.match(answer, /^HTTP\/1\.1 101 Switching Protocols\r\n/);
  assert.match(answer, /Sec-WebSocket-Accept: s3pPLMBiTxaQ9kYGzzhZRbK\+xOo=\r\n/);
  assert.equal(await closed.promise, 1006);
});
