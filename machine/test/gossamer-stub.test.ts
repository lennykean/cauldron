// Gossamer without a kernel: node --test machine/test/gossamer-stub.test.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Connection, Duplex, Outside } from '../src/gossamer.ts';
import { StubGossamer } from '../src/gossamer-stub.ts';

const connection = (address: string, ...names: string[]) =>
  ({ network: 'app', address, prefixLength: 16, gateway: '172.18.0.1', mac: '02:42:ac:12:00:02', names });

const encode = (text: string) => new TextEncoder().encode(text);

async function readAll({ readable }: Duplex): Promise<string> {
  let text = '';
  const decoder = new TextDecoder();
  for await (const chunk of readable) text += decoder.decode(chunk, { stream: true });
  return text;
}

async function writeAll({ writable }: Duplex, text: string): Promise<void> {
  const writer = writable.getWriter();
  await writer.write(encode(text));
  await writer.close();
}

function setUp() {
  const gossamer = new StubGossamer();
  gossamer.addContainer('one', [connection('172.18.0.2', 'web')]);
  gossamer.addContainer('two', [connection('172.18.0.3', 'db', 'postgres')]);
  return gossamer;
}

const outside = (parts: Partial<Outside>): Outside => ({
  connection: (connection) => connection.refuse('ECONNREFUSED'),
  datagram: () => {},
  lookup: async () => null,
  ...parts,
});

test('names lead to addresses, only in the same network', () => {
  const gossamer = setUp();
  gossamer.addContainer('three', [{ ...connection('172.19.0.2', 'secret'), network: 'other' }]);
  assert.deepEqual(gossamer.resolve('one', 'DB.'), ['172.18.0.3']);
  assert.deepEqual(gossamer.resolve('one', 'postgres.app'), ['172.18.0.3']);
  assert.deepEqual(gossamer.resolve('one', 'secret'), []);
  assert.equal(gossamer.nameOf('one', '172.18.0.3'), 'db.app');
  gossamer.leave('two', 'app');
  assert.deepEqual(gossamer.resolve('one', 'db'), []);
});

test('a link is a name that only one container knows', () => {
  const gossamer = setUp();
  gossamer.addContainer('three', [{ ...connection('172.18.0.4', 'run'), links: [['database', 'db'], ['web', 'DB']] }]);
  assert.deepEqual(gossamer.resolve('three', 'Database'), ['172.18.0.3']);
  // It wins over the name of another container.
  assert.deepEqual(gossamer.resolve('three', 'web'), ['172.18.0.3']);
  assert.deepEqual(gossamer.resolve('three', 'postgres'), ['172.18.0.3']);
  assert.deepEqual(gossamer.resolve('one', 'database'), []);
  // The other one can go and come back with another address.
  gossamer.leave('two', 'app');
  assert.deepEqual(gossamer.resolve('three', 'database'), []);
  gossamer.addContainer('two', [connection('172.18.0.9', 'db')]);
  assert.deepEqual(gossamer.resolve('three', 'database'), ['172.18.0.9']);
});

test('an outgoing connection has two directions that end on their own', async () => {
  const gossamer = setUp();
  gossamer.remember('one', 'example.com.', '93.184.216.34');
  const answer = async (connection: Connection) => {
    assert.equal(await readAll(connection), 'question');
    await writeAll(connection, 'answer');
  };
  gossamer.outside = outside({
    connection(request) {
      assert.equal(request.name, 'example.com');
      assert.deepEqual(request.to, { address: '93.184.216.34', port: 80 });
      void answer(request.accept());
    },
  });
  const connection = await gossamer.program('one').connect('93.184.216.34', 80);
  await writeAll(connection, 'question');
  assert.equal(await readAll(connection), 'answer');
  await connection.closed;
});

test('a connection can be refused and reset', async () => {
  const gossamer = setUp();
  gossamer.outside = outside({});
  await assert.rejects(gossamer.program('one').connect('1.2.3.4', 1), { code: 'ECONNREFUSED' });
  gossamer.outside = outside({ connection: (request) => request.accept().reset() });
  const connection = await gossamer.program('one').connect('1.2.3.4', 1);
  await assert.rejects(readAll(connection), { code: 'ECONNRESET' });
});

test('something outside reaches a port of a container', async () => {
  const gossamer = setUp();
  let changes = 0;
  gossamer.watchPorts(() => changes++);
  const stop = gossamer.program('two').listen(5432, async (connection) => {
    assert.equal(connection.remote.address, '172.18.0.1');
    await writeAll(connection, `you said: ${await readAll(connection)}`);
  });
  assert.deepEqual(gossamer.listening('two'), [{ protocol: 'tcp', address: '0.0.0.0', port: 5432 }]);
  const connection = await gossamer.connect('two', 5432);
  await writeAll(connection, 'hello');
  assert.equal(await readAll(connection), 'you said: hello');
  stop();
  assert.equal(changes, 2);
  await assert.rejects(gossamer.connect('two', 5432), { code: 'ECONNREFUSED' });
});

test('a server on 127.0.0.1 is only for previews', async () => {
  const gossamer = setUp();
  gossamer.program('one').listen(3000, (connection) => void writeAll(connection, 'hi'), '127.0.0.1');
  await assert.rejects(gossamer.connect('one', 3000), { code: 'ECONNREFUSED' });
  assert.equal(await readAll(await gossamer.connect('one', 3000, { loopback: true })), 'hi');
});

test('lookups and packets go outside', async () => {
  const gossamer = setUp();
  gossamer.outside = outside({
    lookup: async ({ query }) => new Uint8Array([...query, 1]),
    datagram: ({ data, reply }) => reply(new Uint8Array([...data, 2])),
  });
  const program = gossamer.program('one');
  assert.deepEqual([...(await program.query('127.0.0.11', 53, new Uint8Array([7])))], [7, 1]);
  assert.deepEqual([...(await program.query('8.8.8.8', 123, new Uint8Array([7])))], [7, 2]);
});

test('a slow reader holds up the writer', async () => {
  const gossamer = setUp();
  gossamer.outside = outside({ connection: (request) => void request.accept() });
  const { writable } = await gossamer.program('one').connect('1.2.3.4', 1);
  const writer = writable.getWriter();
  const big = writer.write(new Uint8Array(1 << 20));
  const isDone = await Promise.race([big.then(() => true), new Promise((resolve) => setTimeout(resolve, 20, false))]);
  assert.equal(isDone, false);
});

test('a program connects to a Unix socket whose server is JavaScript', async () => {
  const gossamer = setUp();
  const path = '/var/run/docker.sock';
  const program = gossamer.program('one');
  await assert.rejects(program.open(path), { code: 'ENOENT' });
  const file = await gossamer.openSocket('one', path, async (connection) => {
    assert.deepEqual(connection.program, { pid: 1, uid: 0, gid: 0 });
    // The program ends its side first, and still gets the answer.
    assert.equal(await readAll(connection), 'GET /_ping');
    await writeAll(connection, 'OK');
  });
  const connection = await program.open(path);
  await writeAll(connection, 'GET /_ping');
  assert.equal(await readAll(connection), 'OK');
  await connection.closed;
  // It is only there in this container.
  await assert.rejects(gossamer.program('two').open(path), { code: 'ENOENT' });
  file.close();
  await assert.rejects(program.open(path), { code: 'ENOENT' });
});
