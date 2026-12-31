// The HTTP client, against servers that answer byte by byte as each test says.
import assert from 'node:assert/strict';
import http from 'node:http';
import net, { type AddressInfo, type Socket } from 'node:net';
import { test, type TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { HttpClient, HttpError, type HttpClientOptions, type HttpRequest, type HttpResponse, type Line } from '../src/http.ts';
import { connectionOf } from '../src/way-out-node.ts';

/** Opens a server, and a client for it. `connections` counts what the client opened. */
async function open(t: TestContext, server: net.Server, options?: HttpClientOptions) {
  const count = { connections: 0 };
  const sockets = new Set<Socket>();
  server.on('connection', (socket) => {
    count.connections++;
    sockets.add(socket);
    socket.on('error', () => {});
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const client = new HttpClient(() => new Promise((resolve, reject) => {
    const socket = net.connect({ port, host: '127.0.0.1', allowHalfOpen: true });
    socket.once('error', reject);
    socket.once('connect', () => resolve(connectionOf(socket)));
  }), options);
  t.after(() => {
    client.close();
    for (const socket of sockets) socket.destroy();
    server.close();
  });
  const ask = (target = '/', more: Partial<HttpRequest> = {}) =>
    client.request({ method: 'GET', target, headers: [['Host', 'localhost']], ...more });
  return { client, ask, count, sockets };
}

/** A server that answers each request with these bytes, sent in pieces of this size. */
function says(answer: string, { piece = Infinity, end = false } = {}): net.Server {
  return net.createServer((socket) => void socket.on('data', async () => {
    const bytes = Buffer.from(answer, 'latin1');
    for (let i = 0; i < bytes.length; i += piece) {
      socket.write(bytes.subarray(i, i + piece));
      if (piece < Infinity) await new Promise(setImmediate);
    }
    if (end) socket.end();
  }));
}

const read = async ({ body }: HttpResponse) => (body ? new Response(body).text() : null);

test('reads all ways in which a body can end', async (t) => {
  const cases: [name: string, answer: string, expected: string | null, options?: { end: boolean }][] = [
    ['a length', 'HTTP/1.1 200 OK\r\nContent-Length: 5\r\n\r\nhello', 'hello'],
    ['the same length twice', 'HTTP/1.1 200 OK\r\nContent-Length: 5\r\nContent-Length: 5\r\n\r\nhello', 'hello'],
    ['pieces', 'HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nhello\r\nA;x=y\r\n big world\r\n0\r\nMore: headers\r\n\r\n', 'hello big world'],
    ['the end of the connection', 'HTTP/1.1 200 OK\r\n\r\nhello', 'hello', { end: true }],
    ['the end, with HTTP/1.0', 'HTTP/1.0 200 OK\r\n\r\nhello', 'hello', { end: true }],
    ['nothing', 'HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n', ''],
    ['no body with 204', 'HTTP/1.1 204 No Content\r\n\r\n', null],
    ['no body with 304, whatever the headers say', 'HTTP/1.1 304 Not Modified\r\nContent-Length: 500\r\n\r\n', null],
    ['hints before the answer', 'HTTP/1.1 103 Early Hints\r\nLink: </a.css>\r\n\r\nHTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok', 'ok'],
    ['lines that only end with a line feed', 'HTTP/1.1 200 OK\nContent-Length: 2\n\nok', 'ok'],
  ];
  for (const [name, answer, expected, options] of cases) {
    for (const piece of [Infinity, 1]) {
      await t.test(`${name}${piece === 1 ? ', byte by byte' : ''}`, async (t) => {
        const { ask } = await open(t, says(answer, { piece, ...options }));
        assert.equal(await read(await ask()), expected);
      });
    }
  }
});

test('reads headers as browsers do', async (t) => {
  const { ask } = await open(t, says('HTTP/1.1 404 Nicht gefunden \xfc\r\nX-Two: a\r\nx-two:b  \r\nX-Long: one\r\n  two\r\nno colon here\r\nX-Latin: \xe9\x80\r\nContent-Length: 0\r\n\r\n'));
  const { status, statusText, headers } = await ask();
  assert.equal(status, 404);
  assert.equal(statusText, 'Nicht gefunden \xfc');
  assert.deepEqual(headers, [['X-Two', 'a'], ['x-two', 'b'], ['X-Long', 'one two'], ['X-Latin', '\xe9\x80'], ['Content-Length', '0']]);
});

test('says what is wrong with an answer', async (t) => {
  const cases: [name: string, answer: string, error: object, options?: { end: boolean }][] = [
    ['another protocol', 'SSH-2.0-OpenSSH_9.9\r\n', HttpError],
    ['two lengths', 'HTTP/1.1 200 OK\r\nContent-Length: 5\r\nContent-Length: 6\r\n\r\nhello', HttpError],
    ['headers without an end', `HTTP/1.1 200 OK\r\nX: ${'x'.repeat(300_000)}`, HttpError],
    ['no answer at all', '', { code: 'ECONNRESET' }, { end: true }],
    ['a body that is cut off', 'HTTP/1.1 200 OK\r\nContent-Length: 50\r\n\r\nhello', { code: 'ECONNRESET' }, { end: true }],
    ['pieces that are cut off', 'HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nhel', { code: 'ECONNRESET' }, { end: true }],
    ['a piece without a length', 'HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\nhello\r\n', HttpError],
  ];
  for (const [name, answer, error, options] of cases) {
    await t.test(name, async (t) => {
      const { ask } = await open(t, says(answer, options));
      await assert.rejects(async () => read(await ask()), error);
    });
  }
});

test('uses a connection again', async (t) => {
  const { ask, count } = await open(t, http.createServer((request, response) => void response.end(request.url)));
  for (let i = 0; i < 20; i++) assert.equal(await read(await ask(`/${i}`)), `/${i}`);
  assert.equal(count.connections, 1);
});

test('opens a new connection when the server has closed the old one', async (t) => {
  let answers = 0;
  // It closes each connection after one answer, without saying so.
  const { ask, count } = await open(t, net.createServer((socket) => {
    socket.once('data', () => {
      answers++;
      socket.end('HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok');
    });
  }));
  for (let i = 0; i < 10; i++) {
    assert.equal(await read(await ask('/', { method: 'POST', body: new Blob(['x']) })), 'ok');
    if (i % 2) await sleep(5);
  }
  assert.equal(answers, 10);
  assert.equal(count.connections, 10);
});

test('does not ask again when a new connection breaks', async (t) => {
  const { ask, count } = await open(t, net.createServer((socket) => void socket.once('data', () => socket.end())));
  await assert.rejects(ask(), { code: 'ECONNRESET' });
  assert.equal(count.connections, 1);
});

test('lets at most 6 requests wait for the server, and event streams do not count', async (t) => {
  let now = 0;
  let most = 0;
  const { ask } = await open(t, http.createServer(async (request, response) => {
    if (request.url === '/events') {
      response.writeHead(200, { 'content-type': 'text/event-stream' }).write('data: 1\n\n');
      return;
    }
    most = Math.max(most, ++now);
    await sleep(10);
    now--;
    response.end('done');
  }));
  const stop = new AbortController();
  const streams = await Promise.all(Array.from({ length: 8 }, () => ask('/events', { signal: stop.signal })));
  const answers = await Promise.all(Array.from({ length: 30 }, async () => read(await ask('/'))));
  assert.deepEqual(new Set(answers), new Set(['done']));
  assert.equal(most, 6);
  for (const { body } of streams) assert.equal(new TextDecoder().decode((await body!.getReader().read()).value), 'data: 1\n\n');
  stop.abort();
});

test('sends a body with its length, and streams it', async (t) => {
  const size = 20 << 20;
  const { ask } = await open(t, http.createServer(async (request, response) => {
    let received = 0;
    for await (const piece of request) received += piece.length;
    response.end(JSON.stringify({ length: request.headers['content-length'], coding: request.headers['transfer-encoding'], received }));
  }));
  const body = new Blob(Array.from({ length: 20 }, () => new Uint8Array(1 << 20)));
  assert.equal(await read(await ask('/', { method: 'PUT', body })), JSON.stringify({ length: `${size}`, received: size }));
  assert.equal(await read(await ask('/', { method: 'POST' })), JSON.stringify({ length: '0', received: 0 }));
});

test('passes on an answer that comes before the whole body was sent', async (t) => {
  const { ask, count } = await open(t, net.createServer((socket) => {
    socket.once('data', () => socket.end('HTTP/1.1 413 Too Large\r\nContent-Length: 3\r\n\r\nbig'));
  }));
  const response = await ask('/', { method: 'POST', body: new Blob([new Uint8Array(50 << 20)]) });
  assert.equal(response.status, 413);
  assert.equal(await read(response), 'big');
  assert.equal(count.connections, 1);
});

test('lets the server wait while nobody reads', async (t) => {
  let sent = 0;
  const { ask } = await open(t, http.createServer((_, response) => {
    const more = () => {
      while (sent < 200 << 20) {
        sent += 65536;
        if (!response.write(new Uint8Array(65536))) return void response.once('drain', more);
      }
      response.end();
    };
    more();
  }));
  const { body } = await ask();
  await sleep(300);
  const before = sent;
  assert.ok(before < 20 << 20, `${before >> 20} MB were sent although nobody has read anything`);
  await body!.cancel();
});

test('ends the connection when somebody gives up', async (t) => {
  const { ask, sockets } = await open(t, http.createServer((request, response) => {
    if (request.url === '/slow') return;
    response.write('some');
  }));
  const reason = new Error('gone');
  const waiting = new AbortController();
  const slow = ask('/slow', { signal: waiting.signal });
  setTimeout(() => waiting.abort(reason), 20);
  await assert.rejects(slow, reason);
  const reading = new AbortController();
  const response = await ask('/', { signal: reading.signal });
  reading.abort(reason);
  await assert.rejects(read(response));
  await (await ask('/')).body!.cancel();
  for (let waits = 0; sockets.size > 0 && waits < 500; waits++) await sleep(10);
  assert.equal(sockets.size, 0);
});

test('cancels queued and opening requests without waiting for the connection', { timeout: 5000 }, async () => {
  const first = new AbortController();
  const queued = new AbortController();
  const started = Promise.withResolvers<void>();
  const late = Promise.withResolvers<Line>();
  const closed = Promise.withResolvers<void>();
  const next = new Error('next request got a slot');
  let attempts = 0;
  const client = new HttpClient(async signal => {
    if (++attempts > 1) throw next;
    assert.equal(signal, first.signal);
    started.resolve();
    return late.promise;
  }, { limit: 1 });
  const ask = (signal?: AbortSignal) => client.request({ method: 'GET', target: '/', headers: [], signal });
  const opening = ask(first.signal);
  await started.promise;
  const waiting = ask(queued.signal);
  const following = ask();
  queued.abort(new Error('left queue'));
  await assert.rejects(waiting, queued.signal.reason);
  assert.equal(attempts, 1);
  first.abort(new Error('stopped opening'));
  await Promise.all([assert.rejects(opening, first.signal.reason), assert.rejects(following, next)]);
  assert.equal(attempts, 2);
  late.resolve({ readable: new ReadableStream(), writable: new WritableStream(), reset: closed.resolve });
  await closed.promise;
});

test('gives up while the connection is still being opened', { timeout: 10_000 }, async () => {
  for (const how of ['request', 'upgrade'] as const) {
    const reason = new Error('gone');
    const opening = new AbortController();
    let resets = 0;
    const client = new HttpClient(async () => {
      opening.abort(reason);
      const never = new Promise<never>(() => {});
      return { readable: new ReadableStream(), writable: new WritableStream(), closed: never, reset: () => void resets++ };
    });
    await assert.rejects(client[how]({ method: 'GET', target: '/', headers: [], signal: opening.signal }), reason, how);
    assert.equal(resets, 1, how);
  }
});

test('gives up when the body cannot be read', async (t) => {
  const { ask, sockets } = await open(t, http.createServer(() => {}));
  const body = new Blob(['x'.repeat(1000)]);
  body.stream = () => new ReadableStream({ pull: () => Promise.reject(new DOMException('The file has changed', 'NotReadableError')) });
  await assert.rejects(ask('/', { method: 'POST', body }), { name: 'NotReadableError' });
  await sleep(20);
  assert.equal(sockets.size, 0);
});

test('refuses to send what would break a request apart', async (t) => {
  let received = '';
  const server = says('HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n');
  server.on('connection', (socket) => socket.on('data', (data) => (received += data.toString('latin1'))));
  const { ask } = await open(t, server);
  const cases: [name: string, target: string, more?: Partial<HttpRequest>][] = [
    ['a line break in a header', '/', { headers: [['X', 'a\r\nY: b']] }],
    ['one in the path', '/ HTTP/1.1\r\nY: b'],
    ['a space in the method', '/', { method: 'GET /x' }],
    // Only the last byte of each character is sent. These become a space, \r and \n.
    ['other characters in a header', '/', { headers: [['X', 'a\u010d\u010aY: b']] }],
    ['other characters in the path', '/\u0120HTTP/1.1\u010d\u010aY:\u0120b'],
    ['a length that is none', '/', { method: 'POST', body: { size: '0\r\nY: b' } as unknown as Blob }],
  ];
  for (const [name, target, more] of cases) await assert.rejects(ask(target, more), HttpError, name);
  assert.equal(received, '');
});
