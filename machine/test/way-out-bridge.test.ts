// The way out through the real cauldron-bridge, to servers on this PC.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import dgram from 'node:dgram';
import { once } from 'node:events';
import net from 'node:net';
import { networkInterfaces } from 'node:os';
import { test, type TestContext } from 'node:test';
import { CODE, REASON, TYPE, readReply, writeQuery } from '../src/dns-message.ts';
import type { Connection } from '../src/gossamer.ts';
import { StubGossamer } from '../src/gossamer-stub.ts';
import { Gateway } from '../src/outside.ts';
import { BridgeWayOut, type BridgeOptions, type BridgeState } from '../src/way-out-bridge.ts';
import { HOST_ADDRESS } from '../src/way-out.ts';
import { PAGE, TOKEN, describe, missing, serveNames, serveTcp, startBridge, type AnswerName, type Bridge } from './bridge.ts';

const PC = '127.0.0.1';
const ALLOW_PC = ['--allow', PC];

const check = (name: string, run: (t: TestContext) => Promise<void>) => test(name, { skip: missing, timeout: 30_000 }, run);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const encode = (text: string) => new TextEncoder().encode(text);
const decode = (data: Uint8Array) => new TextDecoder().decode(data);

async function until(isTrue: () => unknown, what: string): Promise<void> {
  for (let i = 0; !(await isTrue()); i++) {
    assert.ok(i < 1000, `It never happened: ${what}`);
    await sleep(10);
  }
}

/** Starts a bridge that ends with the test, or earlier. */
async function bridge(t: TestContext, ...args: string[]): Promise<Bridge> {
  const started = await startBridge(args);
  t.after(() => started.stop());
  return started;
}

/** Connects to a bridge like the page that it allows. */
function connect(t: TestContext, { url }: { url: string }, options: Partial<BridgeOptions> & { origin?: string } = {}): BridgeWayOut {
  const headers = { origin: options.origin ?? PAGE };
  const way = new BridgeWayOut({ url, token: TOKEN, open: (url) => new WebSocket(url, { headers } as never), ...options });
  t.after(() => way.close());
  return way;
}

/** A TCP server that ends after the test. Returns its address. */
async function serve(t: TestContext, handle: (socket: net.Socket) => void) {
  const { port, close } = await serveTcp(handle);
  t.after(close);
  return { address: PC, port };
}

async function readAll({ readable }: Connection): Promise<Buffer> {
  const chunks: Uint8Array[] = [];
  for await (const chunk of readable) chunks.push(chunk);
  return Buffer.concat(chunks);
}

async function say({ writable }: Connection, data: string | Uint8Array): Promise<void> {
  const writer = writable.getWriter();
  await writer.write(typeof data === 'string' ? encode(data) : data);
  await writer.close();
}

/** Sends data as fast as the other end takes it. Returns how much it took so far. */
function flood(socket: net.Socket): () => number {
  let sent = 0;
  const chunk = Buffer.alloc(65536);
  const more = () => {
    while (socket.writable && socket.write(chunk, () => (sent += chunk.length)));
  };
  socket.on('drain', more);
  more();
  return () => sent;
}

check('each direction of a connection ends on its own', async (t) => {
  const server = await serve(t, async (socket) => {
    const question: Buffer[] = [];
    for await (const data of socket.iterator({ destroyOnReturn: false })) question.push(data);
    // The other direction has ended long before this answer.
    await sleep(100);
    socket.end(`you said: ${Buffer.concat(question)}`);
  });
  const way = connect(t, await bridge(t, ...ALLOW_PC));
  const connection = await way.connect(server);
  assert.deepEqual(connection.remote, server);
  assert.notEqual(connection.local.port, 0);
  await say(connection, 'hello');
  assert.equal(`${await readAll(connection)}`, 'you said: hello');
  await connection.closed;
});

check('large data arrives complete in both directions at once', async (t) => {
  const down = randomBytes(40_000_000);
  const received = Promise.withResolvers<string>();
  const server = await serve(t, async (socket) => {
    socket.end(down);
    const chunks: Buffer[] = [];
    for await (const data of socket.iterator({ destroyOnReturn: false })) chunks.push(data);
    received.resolve(describe(Buffer.concat(chunks)));
  });
  const way = connect(t, await bridge(t, ...ALLOW_PC));
  const connection = await way.connect(server);
  const up = randomBytes(30_000_000);
  const [data] = await Promise.all([readAll(connection), say(connection, up)]);
  assert.equal(describe(data), describe(down));
  assert.equal(await received.promise, describe(up));
  await connection.closed;
});

check('a link with small packets works too', async (t) => {
  const server = await serve(t, (socket) => socket.pipe(socket));
  const way = connect(t, await bridge(t, ...ALLOW_PC, '--mtu', '1500'));
  const data = randomBytes(3_000_000);
  const connection = await way.connect(server);
  const [answer] = await Promise.all([readAll(connection), say(connection, data)]);
  assert.equal(describe(answer), describe(data));
});

check('50 connections at once', async (t) => {
  const server = await serve(t, (socket) => socket.pipe(socket));
  const way = connect(t, await bridge(t, ...ALLOW_PC));
  await Promise.all(
    Array.from({ length: 50 }, async (_, i) => {
      const data = randomBytes(500_000 + i);
      const connection = await way.connect(server);
      const [answer] = await Promise.all([readAll(connection), say(connection, data)]);
      assert.equal(describe(answer), describe(data));
      await connection.closed;
    }),
  );
});

check('a reader that stops holds up its server, and nobody else', async (t) => {
  let sent = () => 0;
  const endless = await serve(t, (socket) => void (sent = flood(socket)));
  const other = await serve(t, (socket) => socket.pipe(socket));
  const way = connect(t, await bridge(t, ...ALLOW_PC));
  const slow = await way.connect(endless);
  await sleep(300);
  const before = sent();
  const data = randomBytes(5_000_000);
  const quick = await way.connect(other);
  const [answer] = await Promise.all([readAll(quick), say(quick, data)]);
  assert.equal(describe(answer), describe(data));
  assert.equal(sent(), before, 'the server had to stop');
  assert.ok(before < 10_000_000, `${before} bytes are on their way`);
  // It goes on when somebody reads.
  const reader = slow.readable.getReader();
  for (let read = 0; read < 50_000_000; ) read += (await reader.read()).value!.length;
  slow.reset();
  await slow.closed;
});

check('a server that does not read holds up only its writer', async (t) => {
  const release = Promise.withResolvers<void>();
  const stuck = await serve(t, async (socket) => {
    socket.pause();
    await release.promise;
    socket.on('end', () => socket.end('done')).resume();
  });
  const other = await serve(t, (socket) => socket.pipe(socket));
  const way = connect(t, await bridge(t, ...ALLOW_PC));
  const slow = await way.connect(stuck);
  const writer = slow.writable.getWriter();
  let written = 0;
  const all = (async () => {
    for (let i = 0; i < 200; i++) {
      await writer.write(new Uint8Array(100_000));
      written += 100_000;
    }
    await writer.close();
  })();
  await sleep(300);
  assert.ok(written > 0 && written < 10_000_000, `${written} bytes are on their way`);
  const quick = await way.connect(other);
  await say(quick, 'hello');
  assert.equal(`${await readAll(quick)}`, 'hello');
  release.resolve();
  await all;
  assert.equal(`${await readAll(slow)}`, 'done');
});

// Here the reader waits for its own writer, so nothing may get lost while all buffers are full.
check('an echo does not hang', async (t) => {
  const way = connect(t, await bridge(t, ...ALLOW_PC));
  const data = randomBytes(50_000_000);
  // The program here sends everything back.
  const { port } = await way.listen({ address: PC, port: 0 }, ({ readable, writable }) => void readable.pipeTo(writable));
  const socket = net.connect(port, PC);
  socket.end(data);
  const received: Buffer[] = [];
  for await (const chunk of socket) received.push(chunk);
  assert.equal(describe(Buffer.concat(received)), describe(data));

  // The server does, and the program here is slow to read.
  const connection = await way.connect(await serve(t, (socket) => socket.pipe(socket)));
  const sending = say(connection, data);
  const answer: Uint8Array[] = [];
  for await (const chunk of connection.readable) {
    answer.push(chunk);
    await sleep(1);
  }
  await sending;
  assert.equal(describe(Buffer.concat(answer)), describe(data));
});

check('breaking a connection reaches the other side', async (t) => {
  const broken = Promise.withResolvers<string>();
  const patient = await serve(t, (socket) => {
    socket.on('error', (error: NodeJS.ErrnoException) => broken.resolve(error.code!)).on('data', () => {});
  });
  const rude = await serve(t, (socket) => socket.once('data', () => socket.resetAndDestroy()));
  const way = connect(t, await bridge(t, ...ALLOW_PC));

  const ours = await way.connect(patient);
  ours.reset();
  await ours.closed;
  assert.equal(await broken.promise, 'ECONNRESET');
  await assert.rejects(readAll(ours), { code: 'ECONNRESET' });

  const theirs = await way.connect(rude);
  const writer = theirs.writable.getWriter();
  await writer.write(encode('hello'));
  await assert.rejects(readAll(theirs), { code: 'ECONNRESET' });
  await assert.rejects(writer.closed, { code: 'ECONNRESET' });
  await theirs.closed;
});

check('whoever cancels does not hold up the other side', async (t) => {
  const written = Promise.withResolvers<void>();
  const server = await serve(t, (socket) => void socket.end(Buffer.alloc(20_000_000), () => written.resolve()));
  const way = connect(t, await bridge(t, ...ALLOW_PC));
  const connection = await way.connect(server);
  await connection.readable.cancel();
  await written.promise;
  await connection.writable.close();
  await connection.closed;
});

check('attempts fail with the names that programs know', async (t) => {
  const way = connect(t, await bridge(t, ...ALLOW_PC));
  const { port, close } = await serveTcp(() => {});
  close();
  await assert.rejects(way.connect({ address: PC, port }), { name: 'NetworkError', code: 'ECONNREFUSED' });
  await assert.rejects(way.connect({ address: '2606:4700::1111', port }), { name: 'NetworkError', code: 'ENETUNREACH' });
  await assert.rejects(way.connect({ address: PC, port }, AbortSignal.abort()), { code: 'ETIMEDOUT' });
});

check('giving up ends an attempt', async (t) => {
  // On macOS, nobody answers at 127.0.0.2. Other systems refuse at once.
  if (process.platform !== 'darwin') return t.skip('needs an address that does not answer');
  const started = await bridge(t, '--allow', '127.0.0.0/8');
  const way = connect(t, started);
  await until(() => way.isUp, 'it is on');
  const start = performance.now();
  await assert.rejects(way.connect({ address: '127.0.0.2', port: 9 }, AbortSignal.timeout(200)), { code: 'ETIMEDOUT' });
  assert.ok(performance.now() - start < 1000);
  // The PC does not go on for nobody.
  await until(() => started.log().includes('tcp 127.0.0.2:9: the client gave up'), 'the bridge stops trying');
});

check('blocked addresses fail at once, and say how to allow them', async (t) => {
  const server = await serve(t, (socket) => socket.end('hello'));
  const strict = connect(t, await bridge(t));
  for (const address of [PC, '10.0.0.1', '192.168.1.1', '169.254.169.254']) {
    await assert.rejects(strict.connect({ ...server, address }), { name: 'BlockedError', code: 'EHOSTUNREACH' }, address);
  }
  await assert.rejects(strict.connect(server), { blocked: { address: PC, what: 'a loopback address', option: `--allow ${PC}` } });
  const host = { blocked: { address: HOST_ADDRESS, what: 'this PC', option: '--allow 127.0.0.1' } };
  await assert.rejects(strict.connect({ ...server, address: HOST_ADDRESS }), host);
  await assert.rejects(strict.ping(HOST_ADDRESS), host);
  await assert.rejects(strict.ping('10.0.0.1'), { blocked: { address: '10.0.0.1', what: 'a private address', option: '--allow 10.0.0.1' } });
  // The bridge would not even answer these.
  await assert.rejects(strict.connect({ ...server, address: '224.0.0.1' }), { blocked: { address: '224.0.0.1', what: 'a multicast address', option: null } });
  const refused = Promise.withResolvers<Error>();
  strict.datagrams({ address: '10.0.0.1', port: 9 }, refused.resolve).send(encode('hello'));
  assert.equal((await refused.promise).name, 'BlockedError');

  const open = connect(t, await bridge(t, ...ALLOW_PC));
  for (const address of [PC, HOST_ADDRESS]) assert.equal(`${await readAll(await open.connect({ ...server, address }))}`, 'hello');
  assert.equal(await open.ping(HOST_ADDRESS), true);
});

check('packets go to one address and come back from there', async (t) => {
  const server = dgram.createSocket('udp4');
  server.on('message', (data, { port, address }) => server.send(Buffer.concat([Buffer.from('answer to '), data]), port, address));
  server.bind(0, PC);
  await once(server, 'listening');
  t.after(() => server.close());
  const way = connect(t, await bridge(t, ...ALLOW_PC));
  const large = `${randomBytes(4000).toString('hex')}`;
  // These start before the link is up.
  const answers = ['one', 'two', large].map((text) => {
    const flow = way.datagrams({ address: HOST_ADDRESS, port: server.address().port }, assert.ifError);
    flow.send(encode(text));
    return new Promise<string>((resolve) => (flow.onData = (data) => resolve(decode(data)))).finally(() => flow.close());
  });
  assert.deepEqual(await Promise.all(answers), ['answer to one', 'answer to two', `answer to ${large}`]);

  const closed = Promise.withResolvers<{ code: string }>();
  const { port, close } = await serveTcp(() => {});
  close();
  way.datagrams({ address: PC, port }, closed.resolve).send(encode('hello'));
  assert.equal((await closed.promise).code, 'ECONNREFUSED');
});

/** A name server that ends with the test. Returns its address for `--dns`. */
async function nameServer(t: TestContext, answer: AnswerName): Promise<string> {
  const { address, close } = await serveNames(answer);
  t.after(close);
  return address;
}

check('names', async (t) => {
  let isBusy = true;
  const asked: string[] = [];
  const many = Array.from({ length: 200 }, (_, i) => `93.184.${i}.34`);
  const server = await nameServer(t, ({ name, edns }, isTcp) => {
    asked.push(`${name} ${isTcp ? 'tcp' : 'udp'} ${edns}`);
    switch (name.toLowerCase()) {
      case 'example.com':
        return { code: CODE.ok, records: ['93.184.216.34', '93.184.216.35'] };
      case 'many.example.com':
        return { code: CODE.ok, records: many };
      case 'router.example.com':
        return { code: CODE.ok, records: ['192.168.1.1'] };
      case 'broken.example.com':
        return { code: CODE.failure };
      case 'filtered.example.com':
        return { code: CODE.noSuchName, reason: { code: REASON.blocked, text: 'a list of the name server has it' } };
      case 'slow.example.com':
        isBusy = !isBusy;
        return isBusy ? { code: CODE.ok, records: ['93.184.216.36'] } : null;
      default:
        return { code: CODE.noSuchName };
    }
  });
  const way = connect(t, await bridge(t, '--dns', server));
  assert.deepEqual(await way.lookup('example.com'), ['93.184.216.34', '93.184.216.35']);
  assert.deepEqual(asked.splice(0), ['example.com udp 1232']);
  assert.deepEqual(await way.lookup('many.example.com.'), many);
  assert.deepEqual(asked, ['many.example.com udp 1232', 'many.example.com tcp 1232']);
  await assert.rejects(way.lookup('missing.example.com'), { name: 'LookupError', code: 'ENOTFOUND' });
  await assert.rejects(way.lookup('filtered.example.com'), { name: 'LookupError', code: 'ENOTFOUND' });
  for (const name of ['', '.', 'a..b', 'with space.com', 'x'.repeat(64)]) {
    await assert.rejects(way.lookup(name), { name: 'LookupError', code: 'ENOTFOUND' }, name);
  }
  await assert.rejects(way.lookup('broken.example.com'), { name: 'LookupError', code: 'EAGAIN' });
  await assert.rejects(way.lookup('router.example.com'), {
    name: 'BlockedError',
    blocked: { address: '192.168.1.1', what: 'a private address', option: '--allow 192.168.1.1' },
  });
  // The first question gets lost.
  assert.deepEqual(await way.lookup('slow.example.com'), ['93.184.216.36']);

  const reply = readReply(await way.query(writeQuery('Example.com', TYPE.A, { id: 4711 })));
  assert.equal(reply.id, 4711);
  assert.deepEqual(reply.records.map(({ data }) => data), ['93.184.216.34', '93.184.216.35']);
});

check('without a name server, lookups fail after a moment, and say why', async (t) => {
  const deaf = dgram.createSocket('udp4');
  deaf.bind(0, PC);
  await once(deaf, 'listening');
  t.after(() => deaf.close());
  const { port } = deaf.address();
  const start = performance.now();
  const way = connect(t, await bridge(t, '--dns', `${PC}:${port}`));
  await assert.rejects(way.lookup('example.com'), { name: 'LookupError', code: 'ENETUNREACH' });
  assert.ok(performance.now() - start < 9000);
});

/** Asks a TCP port on this PC, like curl. */
async function ask(port: number, question: string): Promise<string> {
  const socket = net.connect({ host: PC, port, allowHalfOpen: true });
  socket.end(question);
  const chunks: Buffer[] = [];
  for await (const data of socket) chunks.push(data);
  return `${Buffer.concat(chunks)}`;
}

/** Asks a UDP port on this PC. Returns the answer and the port that the question came from. */
async function askPacket(port: number, question: string): Promise<string> {
  const socket = dgram.createSocket('udp4');
  socket.connect(port, PC);
  await once(socket, 'connect');
  socket.send(question);
  const [answer] = await once(socket, 'message');
  socket.close();
  return `${answer}`;
}

async function answerWith(connection: Connection, text: string): Promise<void> {
  await say(connection, `${text}: ${await readAll(connection)}`);
}

check('published ports open on this PC', async (t) => {
  const way = connect(t, await bridge(t));
  // Both have to wait for the link.
  const [one, two] = await Promise.all([
    way.listen({ address: PC, port: 0 }, (connection) => {
      assert.equal(connection.remote.address, PC);
      void answerWith(connection, `one on ${connection.local.port}`);
    }),
    way.listen({ address: PC, port: 0 }, (connection) => void answerWith(connection, 'two')),
  ]);
  const answers = await Promise.all([ask(one.port, 'hello'), ask(two.port, 'hello'), ask(one.port, 'again')]);
  assert.deepEqual(answers, [`one on ${one.port}: hello`, 'two: hello', `one on ${one.port}: again`]);
  const large = randomBytes(5_000_000).toString('base64');
  assert.equal(describe(encode(await ask(two.port, large))), describe(encode(`two: ${large}`)));

  await assert.rejects(way.listen({ address: PC, port: one.port }, () => {}), { code: 'EADDRINUSE' });
  await assert.rejects(way.listen({ address: '0.0.0.0', port: 0 }, () => {}), { code: 'EACCES' });
  const taken = await serve(t, () => {});
  await assert.rejects(way.listen(taken, () => {}), { code: 'EADDRINUSE' });

  // An open connection outlives its port.
  let last: Connection;
  const three = await way.listen({ address: PC, port: 0 }, (connection) => (last = connection));
  const answer = ask(three.port, 'late');
  await until(() => last, 'somebody visits');
  three.close();
  await until(async () => (await ask(three.port, '').catch(({ code }) => code)) === 'ECONNREFUSED', 'the port closes');
  await answerWith(last!, 'three');
  assert.equal(await answer, 'three: late');
  assert.equal(await ask(two.port, 'hello'), 'two: hello');
});

check('a published port can be below 1024, and then other computers get nothing from it', async (t) => {
  const way = connect(t, await bridge(t));
  const listen = (port: number) => way.listen({ address: PC, port }, (connection) => void answerWith(connection, 'low')).catch(({ code }) => code);
  let port = 1023;
  let opened = await listen(port);
  while (opened === 'EADDRINUSE') opened = await listen(--port);
  if (opened === 'EACCES') return; // Linux keeps these for administrators, and Windows some of them.
  assert.equal(await ask(port, 'hello'), 'low: hello');
  assert.equal(await listen(port), 'EADDRINUSE');

  // Somebody who comes to another address of this PC could be on another computer.
  const other = Object.values(networkInterfaces()).flat().find((it) => it?.family === 'IPv4' && !it.internal);
  if (!other) return;
  const stranger = net.connect(port, other.address);
  t.after(() => stranger.destroy());
  stranger.on('data', () => assert.fail('A stranger got something'));
  const [{ code }] = await once(stranger, 'error');
  assert.ok(['ECONNRESET', 'ECONNREFUSED'].includes(code), code);
});

check('a published UDP port keeps its visitors apart', async (t) => {
  const way = connect(t, await bridge(t));
  let visitors = 0;
  const listener = await way.listenDatagrams({ address: PC, port: 0 }, (flow, from) => {
    const number = ++visitors;
    assert.equal(from.address, PC);
    flow.onData = (data) => flow.send(encode(`${decode(data)}, visitor ${number}`));
  });
  const answers = await Promise.all([askPacket(listener.port, 'hello'), askPacket(listener.port, 'hello')]);
  assert.deepEqual(answers.sort(), ['hello, visitor 1', 'hello, visitor 2']);
  await assert.rejects(way.listenDatagrams({ address: PC, port: listener.port }, () => {}), { code: 'EADDRINUSE' });
  listener.close();
});

check('everything works again when the bridge comes back', async (t) => {
  const hello = await serve(t, (socket) => socket.end('hello'));
  const silent = await serve(t, () => {});
  const first = await bridge(t, ...ALLOW_PC);
  const states: BridgeState[] = [];
  const way = connect(t, first, { onChange: (state) => states.push(state) });
  assert.equal(way.state.status, 'connecting');
  const held = await way.connect(silent);
  assert.ok(way.isUp);
  const listener = await way.listen({ address: PC, port: 0 }, (connection) => void answerWith(connection, 'still here'));
  await first.stop();
  await assert.rejects(readAll(held), { code: 'ECONNRESET' });
  await held.closed;
  assert.ok(!way.isUp);

  // After a while, it says that the bridge is gone, and nobody has to wait any more.
  await until(() => way.state.status === 'off', 'it is off');
  assert.equal(way.state.problem, 'unreachable');
  const start = performance.now();
  await assert.rejects(way.connect(hello), { code: 'ENETUNREACH', message: way.state.message });
  await assert.rejects(way.lookup('example.com'), { name: 'LookupError', code: 'EAGAIN' });
  assert.ok(performance.now() - start < 100);
  // This one waits as long as it takes.
  const late = way.listen({ address: PC, port: 0 }, (connection) => void answerWith(connection, 'late'));

  const second = await startBridge(ALLOW_PC, { port: first.port });
  t.after(() => second.stop());
  assert.equal(await ask((await late).port, 'hello'), 'late: hello');
  assert.equal(`${await readAll(await way.connect(hello))}`, 'hello');
  assert.equal(await ask(listener.port, 'hello'), 'still here: hello');
  assert.deepEqual(states.map(({ status }) => status), ['on', 'connecting', 'off', 'on']);
});

/** Count real bind replies, including those during a reconnect. */
async function publishedServer(t: TestContext, loseFirstReply = false) {
  const first = await bridge(t);
  const server = await serveTcp(() => {});
  t.after(server.close);
  const { port: hostPort } = server;
  const replies: number[] = [];
  const way = connect(t, first, {
    open(url) {
      const socket = new WebSocket(url, { headers: { origin: PAGE } } as never);
      socket.addEventListener('message', (event) => {
        if (typeof event.data !== 'string') return;
        const message = JSON.parse(event.data);
        if (message.type !== 'published') return;
        for (const port of message.ports) replies.push(port.host_port);
        if (loseFirstReply) {
          loseFirstReply = false;
          event.stopImmediatePropagation();
        }
      });
      return socket;
    },
  });
  const gossamer = new StubGossamer();
  gossamer.addContainer('web', [{ network: 'app', address: '172.18.0.2', prefixLength: 16, gateway: '172.18.0.1', mac: '02:42:ac:12:00:02', names: [] }]);
  gossamer.program('web').listen(80, (connection) => void answerWith(connection, 'web'));
  const states: string[] = [];
  const refused: number[] = [];
  const gateway = new Gateway(gossamer, {
    bridge: way,
    onPorts: () => states.push(gateway.openPorts.list()[0]?.onThisPc ?? 'gone'),
    onRefused: ({ port }) => refused.push(port!),
  });
  t.after(() => gateway.close());
  const { openPorts } = gateway;
  await until(() => way.isUp, 'the bridge connects');
  const publish = () => openPorts.publish('web', [{ protocol: 'tcp', containerPort: 80, hostAddress: PC, hostPort, fixed: true }]);
  const disconnect = async () => {
    await first.stop();
    await until(() => !way.isUp, 'the bridge disconnects');
    replies.length = 0;
  };
  const reconnect = async () => {
    const second = await startBridge([], { port: first.port });
    t.after(() => second.stop());
    await until(() => way.isUp, 'the bridge reconnects');
    // Replies come in order. This one follows any ports opened on reconnect.
    (await way.listen({ address: PC, port: 0 }, () => {})).close();
  };
  return { openPorts, hostPort, states, refused, replies, publish, disconnect, reconnect, release: server.close };
}

check('a published port only reports open on the link that bound it', async (t) => {
  const { openPorts, hostPort, states, refused, publish, disconnect, reconnect, release } = await publishedServer(t);
  release();
  await publish();
  await disconnect();
  const other = await serveTcp((socket) => socket.end('other'), hostPort);
  t.after(other.close);
  await reconnect();
  assert.equal(await ask(hostPort, ''), 'other');
  assert.deepEqual(states, ['off', 'open', 'off', 'inUse']);
  assert.deepEqual(refused, [hostPort]);
  other.close();
  openPorts.tryAgain();
  await until(() => states.at(-1) === 'open', 'the port opens after release');
  assert.equal(await ask(hostPort, 'again'), 'web: again');
  openPorts.end('web');
  assert.equal(states.at(-1), 'gone');
  await until(async () => (await ask(hostPort, '').catch(({ code }) => code)) === 'ECONNREFUSED', 'the port closes');
});

check('losing the publish reply lets the container start before reconnect', async (t) => {
  const { openPorts, hostPort, replies, publish, disconnect, reconnect, release } = await publishedServer(t, true);
  release();
  const opening = publish();
  await until(() => replies.length, 'the first reply is withheld');
  await disconnect();
  const turn = new Promise<boolean>((resolve) => setImmediate(resolve, false));
  assert.ok(await Promise.race([opening.then(() => true), turn]), 'startup still waits for the disconnected bridge');
  assert.equal(openPorts.list()[0]?.onThisPc, 'off');
  await reconnect();
  assert.equal(await ask(hostPort, 'back'), 'web: back');
});

check('retrying a busy port offline binds it just once when the bridge returns', async (t) => {
  const { openPorts, hostPort, replies, refused, publish, disconnect, reconnect, release } = await publishedServer(t);
  await publish();
  assert.equal(openPorts.list()[0]?.onThisPc, 'inUse');
  await disconnect();
  release();
  openPorts.tryAgain();
  openPorts.tryAgain();
  await reconnect();
  assert.deepEqual(replies.filter((port) => port === hostPort), [hostPort]);
  assert.deepEqual(refused, [hostPort]);
  assert.equal(openPorts.list()[0]?.onThisPc, 'open');
  assert.equal(await ask(hostPort, 'back'), 'web: back');
});

check('a busy port removed offline is not published on the next link', async (t) => {
  const { openPorts, hostPort, replies, publish, disconnect, reconnect, release } = await publishedServer(t);
  await publish();
  await disconnect();
  openPorts.tryAgain();
  openPorts.end('web');
  release();
  await reconnect();
  assert.equal(replies.includes(hostPort), false);
  assert.deepEqual(openPorts.list(), []);
});

check('a container started and removed without a link leaves no pending bind', async (t) => {
  const { openPorts, hostPort, replies, publish, disconnect, reconnect, release } = await publishedServer(t);
  release();
  await disconnect();
  const opening = publish();
  openPorts.end('web');
  await reconnect();
  await opening;
  assert.equal(replies.includes(hostPort), false);
  assert.deepEqual(openPorts.list(), []);
});

check('retrying while a bind is in flight keeps the first result', async (t) => {
  const { openPorts, hostPort, replies, publish, release } = await publishedServer(t);
  await publish();
  release();
  replies.length = 0;
  openPorts.tryAgain();
  openPorts.tryAgain();
  await until(() => openPorts.list()[0]?.onThisPc === 'open', 'one retry opens the port');
  assert.equal(await ask(hostPort, 'back'), 'web: back');
  assert.deepEqual(replies, [hostPort]);
});

check('a crash of the bridge is noticed too', async (t) => {
  const first = await bridge(t, ...ALLOW_PC);
  const way = connect(t, first);
  await until(() => way.isUp, 'it is on');
  const { closed } = await way.connect(await serve(t, () => {}));
  await first.stop('SIGKILL');
  await closed;
  assert.ok(!way.isUp);
});

check('containers use it through the gateway', async (t) => {
  const dns = await nameServer(t, ({ name }) => (name === 'example.com' ? { code: CODE.ok, records: ['93.184.216.34'] } : { code: CODE.noSuchName }));
  const args = [...ALLOW_PC, '--dns', dns];
  const first = await bridge(t, ...args);
  const gossamer = new StubGossamer();
  for (const [name, address] of [['one', '172.18.0.2'], ['two', '172.18.0.3']] as const) {
    gossamer.addContainer(name, [{ network: 'app', address, prefixLength: 16, gateway: '172.18.0.1', mac: '02:42:ac:12:00:02', names: [] }]);
  }
  const refusals: string[] = [];
  const gateway = new Gateway(gossamer, { onRefused: ({ message, advice }) => refusals.push(`${message} ${advice}`) });
  gossamer.outside = gateway;
  t.after(() => gateway.close());
  gossamer.program('two').listen(80, (connection) => void answerWith(connection, 'container two'));

  // The container starts before the bridge is there.
  const { port: hostPort, close } = await serveTcp(() => {});
  close();
  await gateway.openPorts.publish('two', [{ protocol: 'tcp', containerPort: 80, hostAddress: '0.0.0.0', hostPort }]);
  const way = connect(t, first);
  gateway.bridge = way;
  const visit = () => ask(hostPort, 'hello').catch(({ code }) => code);
  await until(async () => (await visit()) === 'container two: hello', 'the published port opens');

  const program = gossamer.program('one');
  const find = async (name: string) => readReply(await program.query('127.0.0.11', 53, writeQuery(name, TYPE.A, { id: 7 })));
  assert.equal((await find('example.com')).records[0]!.data, '93.184.216.34');
  assert.equal((await find('missing.example.com')).code, CODE.noSuchName);
  const host = (await find('host.docker.internal')).records[0]!.data;
  const server = await serve(t, (socket) => socket.pipe(socket));
  const data = randomBytes(5_000_000);
  const connection = await program.connect(host, server.port);
  const [answer] = await Promise.all([readAll(connection), say(connection, data)]);
  assert.equal(describe(answer), describe(data));
  await assert.rejects(program.connect('10.0.0.1', 80), { code: 'EHOSTUNREACH' });
  assert.deepEqual(refusals, [
    'This app tried to reach 10.0.0.1, which is a private address. To allow it, start cauldron-bridge with --allow 10.0.0.1.',
  ]);

  // Nobody has to do anything when the bridge comes back.
  await first.stop();
  assert.equal(await visit(), 'ECONNREFUSED');
  const second = await startBridge(args, { port: first.port });
  t.after(() => second.stop());
  await until(async () => (await visit()) === 'container two: hello', 'the published port opens again');
  gateway.openPorts.end('two');
  await until(async () => (await visit()) === 'ECONNREFUSED', 'the port closes');
});

check('it says why it is off, and only tries again if that can help', async (t) => {
  const started = await bridge(t);
  const wrong = connect(t, started, { token: 'not the right token' });
  await until(() => wrong.state.status === 'off', 'it is off');
  assert.equal(wrong.state.problem, 'wrongToken');
  assert.match(wrong.state.message, /token/);
  await assert.rejects(wrong.connect({ address: PC, port: 1 }), { code: 'ENETUNREACH', message: wrong.state.message });

  // A browser does not say whether the bridge is not there, or does not like this page.
  const stranger = connect(t, started, { origin: 'http://other.example' });
  const nobody = connect(t, { url: 'ws://127.0.0.1:1/' });
  for (const way of [stranger, nobody]) {
    await until(() => way.state.status === 'off', 'it is off');
    assert.equal(way.state.problem, 'unreachable');
    assert.match(way.state.message, /not running.*--origin/);
  }

  const many = Array.from({ length: 17 }, () => connect(t, started));
  await until(() => many.every(({ state }) => state.status !== 'connecting'), 'all have an answer');
  const [late, ...others] = many.filter(({ isUp }) => !isUp);
  assert.deepEqual(others, []);
  assert.equal(late!.state.problem, 'tooManyClients');
  many.find(({ isUp }) => isUp)!.close();
  await until(() => late!.isUp, 'there is room now');
});

check('close ends everything', async (t) => {
  const server = await serve(t, () => {});
  const way = connect(t, await bridge(t, ...ALLOW_PC));
  const { closed } = await way.connect(server);
  const listener = await way.listen({ address: PC, port: 0 }, () => {});
  const other = connect(t, { url: 'ws://127.0.0.1:1/' });
  const waiting = assert.rejects(other.listen({ address: PC, port: 0 }, () => {}), { code: 'ENETUNREACH' });
  way.close();
  other.close();
  await Promise.all([closed, waiting]);
  assert.deepEqual([way.state.status, way.state.problem], ['off', 'closed']);
  await assert.rejects(way.connect(server), { code: 'ENETUNREACH' });
  await until(async () => (await ask(listener.port, '').catch(({ code }) => code)) === 'ECONNREFUSED', 'the port closes');
});
