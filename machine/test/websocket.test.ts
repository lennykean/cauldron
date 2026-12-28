// The WebSocket client, against the server of the `ws` package, and against raw sockets for what
// that server would never do.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import net, { type AddressInfo, type Socket } from 'node:net';
import { test, type TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { WebSocketServer, type ServerOptions, type WebSocket as ServerSocket } from 'ws';
import { HttpClient } from '../src/http.ts';
import { connectionOf } from '../src/way-out-node.ts';
import { WebSocketConnection, type SocketRequest } from '../src/websocket.ts';

type Event = string | Uint8Array | { code: number; reason: string; isClean: boolean };

async function connectTo(t: TestContext, port: number, more: Partial<SocketRequest> = {}) {
  const http = new HttpClient(() => new Promise((resolve, reject) => {
    const socket = net.connect({ port, host: '127.0.0.1', allowHalfOpen: true });
    socket.once('error', reject);
    socket.once('connect', () => resolve(connectionOf(socket)));
    t.after(() => socket.destroy());
  }));
  const socket = await WebSocketConnection.open(http, { target: '/', headers: [['Host', 'localhost']], protocols: [], ...more });
  const events: Event[] = [];
  let tell = () => {};
  const add = (event: Event) => {
    events.push(event);
    tell();
  };
  /** Waits for the next event. */
  const next = async (): Promise<Event> => {
    while (!events.length) await new Promise<void>((resolve) => (tell = resolve));
    return events.shift()!;
  };
  const listen = () => socket.listen({ onMessage: add, onClose: (code, reason, isClean) => add({ code, reason, isClean }) });
  return { socket, next, listen };
}

async function openServer(t: TestContext, onSocket: (socket: ServerSocket) => void, options: ServerOptions = {}): Promise<number> {
  const server = new WebSocketServer({ port: 0, host: '127.0.0.1', ...options });
  server.on('connection', onSocket);
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => {
    for (const socket of server.clients) socket.terminate();
    server.close();
  });
  return (server.address() as AddressInfo).port;
}

/** A server that accepts the WebSocket, and then does what the test says. */
async function openRaw(t: TestContext, use: (socket: Socket) => void, accept?: string): Promise<number> {
  const server = net.createServer((socket) => {
    socket.on('error', () => {});
    socket.once('data', (request) => {
      const [, key] = /sec-websocket-key: (.*)\r\n/i.exec(request.toString())!;
      const right = createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
      socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept ?? right}\r\n\r\n`);
      use(socket);
    });
    t.after(() => socket.destroy());
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  return (server.address() as AddressInfo).port;
}

test('sends and receives messages of all sizes', async (t) => {
  const port = await openServer(t, (socket) => socket.on('message', (data, isBinary) => socket.send(data, { binary: isBinary })), { perMessageDeflate: true });
  const { socket, next, listen } = await connectTo(t, port);
  listen();
  for (const size of [0, 1, 3, 4, 125, 126, 127, 65535, 65536, 65537, 5_000_000]) {
    void socket.send('ü'.repeat(size));
    assert.ok((await next()) === 'ü'.repeat(size), `a text of ${size} characters came back changed`);
    const bytes = new Uint8Array(size).map((_, i) => i * 7);
    void socket.send(bytes);
    const answer = (await next()) as Uint8Array;
    assert.ok(Buffer.compare(answer, bytes) === 0, `${size} bytes came back changed`);
  }
});

test('puts messages together, and answers pings in between', async (t) => {
  const port = await openServer(t, async (socket) => {
    socket.send('one ', { fin: false });
    const pong = new Promise<Buffer>((resolve) => socket.once('pong', resolve));
    socket.ping('are you there');
    assert.equal((await pong).toString(), 'are you there');
    socket.send('two ', { fin: false });
    socket.send('three', { fin: true });
  });
  const { next, listen } = await connectTo(t, port);
  listen();
  assert.equal(await next(), 'one two three');
});

test('a message can have very many parts, and some with nothing in them', async (t) => {
  const part = (first: number, text: string) => Buffer.from([first, text.length, ...Buffer.from(text)]);
  const port = await openRaw(t, (socket) => {
    const parts = Array.from({ length: 200_000 }, (_, i) => part(i ? 0 : 1, i % 2 ? 'x' : ''));
    socket.write(Buffer.concat([...parts, part(0x80, 'end')]));
  });
  const { next, listen } = await connectTo(t, port);
  listen();
  assert.equal(await next(), `${'x'.repeat(100_000)}end`);
});

test('a server that sends pings without reading only gets the answers that have room, and the last one', async (t) => {
  const COUNT = 200_000;
  const answers = Promise.withResolvers<number[]>();
  const port = await openRaw(t, (socket) => {
    socket.pause();
    const pings = Array.from({ length: COUNT }, (_, i) => Buffer.concat([Buffer.from([0x89, 100]), Buffer.from(`${i}`.padEnd(100))]));
    socket.write(Buffer.concat(pings), async () => {
      await sleep(200);
      const seen: number[] = [];
      let rest = Buffer.alloc(0);
      socket.on('data', (data: Buffer) => {
        rest = Buffer.concat([rest, data]);
        // Two bytes, the mask, and a hundred bytes that were changed with it.
        for (; rest.length >= 106; rest = rest.subarray(106)) {
          assert.deepEqual([...rest.subarray(0, 2)], [0x8a, 0x80 | 100]);
          const text = rest.subarray(6, 106).map((byte, i) => byte ^ rest[2 + (i % 4)]!);
          seen.push(Number(Buffer.from(text).toString()));
        }
        if (seen.at(-1) === COUNT - 1) answers.resolve(seen);
      });
      socket.resume();
    });
  });
  const { listen } = await connectTo(t, port);
  listen();
  const seen = await answers.promise;
  assert.ok(seen.length < COUNT / 2, `${seen.length} answers were waiting`);
  assert.deepEqual(seen, seen.toSorted((a, b) => a - b));
});

test('sends the headers and protocols, and tells which one was chosen', async (t) => {
  const seen = Promise.withResolvers<{ headers: Record<string, unknown>; url?: string }>();
  const port = await openServer(t, (socket) => socket.send('hello'), {
    handleProtocols: () => 'vite-hmr',
    verifyClient: ({ req }: { req: { headers: Record<string, unknown>; url?: string } }) => (seen.resolve(req), true),
  });
  const { socket, next, listen } = await connectTo(t, port, {
    target: '/hmr?token=x', protocols: ['vite-ping', 'vite-hmr'], headers: [['Host', 'localhost:5173'], ['Origin', 'http://localhost:5173'], ['Cookie', 'a=1']],
  });
  listen();
  assert.equal(socket.protocol, 'vite-hmr');
  assert.equal(await next(), 'hello');
  const { headers, url } = await seen.promise;
  assert.equal(url, '/hmr?token=x');
  assert.equal(headers.host, 'localhost:5173');
  assert.equal(headers.origin, 'http://localhost:5173');
  assert.equal(headers.cookie, 'a=1');
  assert.equal(headers['sec-websocket-protocol'], 'vite-ping, vite-hmr');
});

test('ends a connection from both sides', async (t) => {
  const closed: [number, string][] = [];
  const port = await openServer(t, (socket) => {
    socket.on('close', (code, reason) => closed.push([code, reason.toString()]));
    socket.on('message', (text) => void (text.toString() === 'end' && socket.close(4001, 'as you wish')));
  });
  const one = await connectTo(t, port);
  one.listen();
  one.socket.close(1000, 'bye');
  assert.deepEqual(await one.next(), { code: 1000, reason: 'bye', isClean: true });
  const two = await connectTo(t, port);
  two.listen();
  await two.socket.send('end');
  assert.deepEqual(await two.next(), { code: 4001, reason: 'as you wish', isClean: true });
  const three = await connectTo(t, port);
  three.listen();
  three.socket.close();
  assert.deepEqual(await three.next(), { code: 1005, reason: '', isClean: true });
  await sleep(50);
  assert.deepEqual(closed, [[1000, 'bye'], [4001, ''], [1005, '']]);
});

test('notices when the server is gone', async (t) => {
  const port = await openServer(t, (socket) => socket.terminate());
  const { next, listen } = await connectTo(t, port);
  listen();
  assert.deepEqual(await next(), { code: 1006, reason: '', isClean: false });
});

test('does not wait for ever for the end', async (t) => {
  const port = await openRaw(t, () => {});
  const { socket, next, listen } = await connectTo(t, port);
  listen();
  const start = performance.now();
  socket.close(1000);
  assert.deepEqual(await next(), { code: 1006, reason: '', isClean: false });
  assert.ok(performance.now() - start < 4000);
});

test('fails when the server does not want to', async (t) => {
  const refusing = await openServer(t, () => {}, { verifyClient: () => false });
  await assert.rejects(connectTo(t, refusing), /answered with 401/);
  const wrong = await openRaw(t, () => {}, 'nonsense');
  await assert.rejects(connectTo(t, wrong), /did not agree/);
});

test('ends the connection when the server breaks the rules', async (t) => {
  const cases: [name: string, frame: number[], code: number][] = [
    ['a mask', [0x81, 0x81, 1, 2, 3, 4, 5], 1002],
    ['an extension', [0xc1, 1, 65], 1002],
    ['an unknown type', [0x83, 0], 1002],
    ['a part of nothing', [0x80, 1, 65], 1002],
    ['a long ping', [0x89, 126, 0, 200], 1002],
    ['a text that is not UTF-8', [0x81, 1, 0xff], 1007],
    ['a close code that is cut off', [0x88, 1, 3], 1002],
    ['a message that is too large', [0x82, 127, 0, 0, 1, 0, 0, 0, 0, 0], 1009],
  ];
  for (const [name, frame, code] of cases) {
    await t.test(name, async (t) => {
      const answer = Promise.withResolvers<number>();
      const port = await openRaw(t, (socket) => {
        // A close frame with a mask: two bytes, four bytes of mask, and the code.
        socket.once('data', (data: Buffer) => answer.resolve(((data[6]! ^ data[2]!) << 8) | (data[7]! ^ data[3]!)));
        socket.write(Uint8Array.from(frame));
      });
      const { next, listen } = await connectTo(t, port);
      listen();
      assert.deepEqual(await next(), { code: 1006, reason: '', isClean: false });
      assert.equal(await answer.promise, code);
    });
  }
});

test('lets the server wait while nobody takes its messages', async (t) => {
  const server = Promise.withResolvers<ServerSocket>();
  const port = await openServer(t, (socket) => server.resolve(socket));
  const { socket } = await connectTo(t, port);
  let messages = 0;
  const go = Promise.withResolvers<void>();
  socket.listen({ onMessage: async () => (messages++, go.promise), onClose() {} });
  const other = await server.promise;
  for (let i = 0; i < 200; i++) other.send(new Uint8Array(1 << 18));
  await sleep(200);
  assert.equal(messages, 1);
  assert.ok(other.bufferedAmount > 20 << 20, `only ${other.bufferedAmount} bytes are waiting`);
  go.resolve();
  while (messages < 200) await sleep(10);
});
