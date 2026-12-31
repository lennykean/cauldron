// Where connections to the outside go, and what name lookups answer. Containers are played by
// StubGossamer, and the bridge by a list of what it was asked.
import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { CODE, TYPE, readReply, writeQuery } from '../src/dns-message.ts';
import { NetworkError, type Connection, type DatagramFlow, type Endpoint } from '../src/gossamer.ts';
import { createConnection, StubGossamer } from '../src/gossamer-stub.ts';
import { Gateway, type GatewayOptions, type Refusal, type WebProxy } from '../src/outside.ts';
import { Placeholders, SCRY_ADDRESS } from '../src/placeholders.ts';
import type { Carrier } from '../src/types.ts';
import { BlockedError, HOST_ADDRESS, LookupError, type Listener, type WayOut } from '../src/way-out.ts';

const encode = (text: string) => new TextEncoder().encode(text);
const decode = (data: Uint8Array) => new TextDecoder().decode(data);

async function readAll({ readable }: Connection): Promise<string> {
  let text = '';
  for await (const chunk of readable) text += decode(chunk);
  return text;
}

async function say({ writable }: Connection, text: string): Promise<void> {
  const writer = writable.getWriter();
  await writer.write(encode(text));
  await writer.close();
}

/** Answers every connection with where it went. */
class FakeBridge implements WayOut {
  isUp = true;
  readonly names: Record<string, string[]> = { 'example.com': ['93.184.216.34'], 'many.example.com': ['1.1.1.1', '1.0.0.1'] };
  readonly asked: string[] = [];
  readonly open = new Map<string, { accept: (connection: Connection) => void; acceptFlow: (flow: DatagramFlow, from: Endpoint) => void }>();
  readonly used = new Set<number>();
  readonly forbidden = new Set<number>();
  up = Promise.resolve();

  async connect({ address, port }: Endpoint): Promise<Connection> {
    this.asked.push(`connect ${address} ${port}`);
    if (address === '10.0.0.5') throw new BlockedError({ address, what: 'a private address', option: `--allow ${address}` });
    if (address === HOST_ADDRESS) throw new BlockedError({ address, what: 'this PC', option: '--allow 127.0.0.1' });
    if (port === 1) throw new NetworkError('ECONNREFUSED');
    const [here, there] = createConnection({ address: '10.228.53.2', port: 1 }, { address, port });
    void say(there, `bridge ${address} ${port}`);
    return here;
  }

  datagrams({ address, port }: Endpoint, onError: (error: NetworkError) => void): DatagramFlow {
    this.asked.push(`datagrams ${address} ${port}`);
    const flow: DatagramFlow = {
      onData: null,
      send: (data) => queueMicrotask(() => (port === 1 ? onError(new NetworkError('ECONNREFUSED')) : flow.onData?.(encode(`${address} ${decode(data)}`)))),
      close: () => {},
    };
    return flow;
  }

  async lookup(name: string): Promise<string[]> {
    this.asked.push(`lookup ${name}`);
    if (name === 'router.example.com') throw new BlockedError({ address: '10.0.0.5', what: 'a private address', option: '--allow 10.0.0.5' });
    if (name === 'broken.example.com') throw new LookupError('EAGAIN');
    if (name === 'far.example.com') throw new LookupError('ENETUNREACH');
    const found = this.names[name];
    if (!found) throw new LookupError('ENOTFOUND');
    return found;
  }

  async query(message: Uint8Array): Promise<Uint8Array> {
    this.asked.push('query');
    const answer = message.slice();
    answer[2]! |= 0x80;
    return answer;
  }

  async ping(address: string): Promise<boolean> {
    this.asked.push(`ping ${address}`);
    return true;
  }

  async listen(at: Endpoint, accept: (connection: Connection) => void): Promise<Listener> {
    return this.#listen(at, { accept, acceptFlow: () => {} });
  }

  async listenDatagrams(at: Endpoint, acceptFlow: (flow: DatagramFlow, from: Endpoint) => void): Promise<Listener> {
    return this.#listen(at, { accept: () => {}, acceptFlow });
  }

  async #listen({ address, port }: Endpoint, handlers: { accept: (connection: Connection) => void; acceptFlow: (flow: DatagramFlow, from: Endpoint) => void }) {
    await this.up;
    if (this.used.has(port)) throw new NetworkError('EADDRINUSE');
    if (this.forbidden.has(port)) throw new NetworkError('EACCES');
    const key = `${address}:${port}`;
    this.open.set(key, handlers);
    return { port, close: () => void this.open.delete(key) };
  }

  close(): void {}
}

/** Answers with where the connection was supposed to go. */
const scry: WebProxy = {
  async handleConnection({ readable, writable, destination, onEvent }) {
    const question = await readAll({ readable } as Connection);
    if (question === 'closed site') onEvent?.({ kind: 'site-refuses', host: 'deb.debian.org' });
    await say({ writable } as Connection, `scry ${destination?.host} ${destination?.port} ${question}`);
  },
};

/** The engine passes the ID of a network, which would be too long for a name. */
const NETWORK = { network: 'c0'.repeat(32), networkName: 'app' };

function setUp(t: TestContext, options: GatewayOptions = {}) {
  const gossamer = new StubGossamer();
  const connection = (address: string, ...names: string[]) =>
    ({ ...NETWORK, address, prefixLength: 16, gateway: '172.18.0.1', mac: '02:42:ac:12:00:02', names });
  gossamer.addContainer('one', [connection('172.18.0.2', 'web')]);
  gossamer.addContainer('two', [connection('172.18.0.3', 'db', 'postgres')]);
  const refusals: Refusal[] = [];
  const gateway = new Gateway(gossamer, { scry, onRefused: (refusal) => refusals.push(refusal), ...options });
  gossamer.outside = gateway;
  t.after(() => gateway.close());
  const program = gossamer.program('one');
  const ask = async (name: string, type: number = TYPE.A, edns?: number) => readReply(await program.query('127.0.0.11', 53, writeQuery(name, type, { id: 7, edns })));
  const find = async (name: string) => (await ask(name)).records[0]!.data;
  const fetch = async (address: string, port: number, text = '') => {
    const connected = await program.connect(address, port);
    await say(connected, text);
    return readAll(connected);
  };
  return { gossamer, gateway, program, refusals, ask, find, fetch };
}

/** The open ports, after everybody had time to notice them. */
async function settle(openPorts: Gateway['openPorts']) {
  await new Promise((resolve) => setTimeout(resolve, 60));
  return openPorts.list();
}

test('containers find each other, and nobody else is asked', async (t) => {
  const bridge = new FakeBridge();
  const { ask } = setUp(t, { bridge });
  for (const name of ['db', 'DB', 'postgres', 'db.app']) {
    const { code, records, id } = await ask(name);
    assert.equal(code, CODE.ok);
    assert.equal(id, 7);
    assert.deepEqual(records.map(({ data }) => data), ['172.18.0.3'], name);
  }
  // The name exists, so the answer about IPv6 must not say otherwise: musl would believe it.
  assert.deepEqual(await ask('db', TYPE.AAAA), { id: 7, code: CODE.ok, isCut: false, records: [] });
  assert.equal((await ask('3.0.18.172.in-addr.arpa', TYPE.PTR)).records[0]!.data, 'db.app');
  assert.equal((await ask('cache')).code, CODE.noSuchName);
  assert.equal((await ask('cache', TYPE.AAAA)).code, CODE.noSuchName);
  assert.deepEqual(bridge.asked, []);
});

test('a container without a gateway finds its neighbours, and asks nobody outside', async (t) => {
  const bridge = new FakeBridge();
  const { gossamer, refusals } = setUp(t, { bridge });
  const inside = { network: 'internal', prefixLength: 16, gateway: null, mac: '02:42:ac:13:00:02' };
  gossamer.addContainer('three', [{ ...inside, address: '172.19.0.2', names: ['app'] }]);
  gossamer.addContainer('four', [{ ...inside, address: '172.19.0.3', names: ['store'] }]);
  gossamer.addContainer('five', []);
  const ask = async (container: string, name: string, type: number) =>
    readReply(await gossamer.program(container).query('127.0.0.11', 53, writeQuery(name, type, { id: 7 })));
  assert.equal((await ask('three', 'store', TYPE.A)).records[0]!.data, '172.19.0.3');
  // Nor does it learn what others have asked for.
  bridge.isUp = false;
  const [placeholder] = (await ask('one', 'example.com', TYPE.A)).records;
  const reverse = `${placeholder!.data.split('.').reverse().join('.')}.in-addr.arpa`;
  assert.equal((await ask('one', reverse, TYPE.PTR)).records[0]!.data, 'example.com');
  assert.equal((await ask('three', reverse, TYPE.PTR)).code, CODE.noSuchName);
  bridge.isUp = true;
  for (const container of ['three', 'five']) {
    for (const type of [TYPE.A, TYPE.AAAA, TYPE.MX, TYPE.TXT]) {
      assert.equal((await ask(container, 'secret.example.com', type)).code, CODE.noSuchName);
    }
  }
  assert.deepEqual([bridge.asked, refusals], [[], []]);
});

test('while the bridge is connecting, everybody waits until it is clear whether it works', async (t) => {
  const start = () => {
    const clear = Promise.withResolvers<void>();
    const bridge = Object.assign(new FakeBridge(), { isUp: false, settled: () => clear.promise });
    const world = setUp(t, { bridge });
    const { find, fetch, program, gateway } = world;
    const early = Promise.allSettled([
      find('example.com'),
      fetch('1.1.1.1', 443),
      fetch('1.1.1.1', 80),
      program.query('9.9.9.9', 123, encode('time')).then(decode),
      gateway.ping({ container: 'one', address: '1.1.1.1', name: null }),
      gateway.openPorts.publish('two', [{ hostAddress: '', hostPort: 5432, containerPort: 5432, protocol: 'tcp' }]).then(() => bridge.open.size),
    ]);
    const decide = (isUp: boolean) => {
      bridge.isUp = isUp;
      clear.resolve();
      return early.then((results) => results.map((result) => (result.status === 'fulfilled' ? result.value : result.reason.code)));
    };
    return { ...world, decide };
  };
  const works = start();
  const answers = ['93.184.216.34', 'bridge 1.1.1.1 443', 'bridge 1.1.1.1 80', '9.9.9.9 time', true, 1];
  assert.deepEqual(await works.decide(true), answers);
  assert.deepEqual(works.refusals, []);

  const fails = start();
  const [address, ...others] = await fails.decide(false);
  assert.match(`${address}`, /^198\.18\./);
  assert.deepEqual(others.slice(0, 4), ['ENETUNREACH', 'scry 1.1.1.1 80 ', 'ENETUNREACH', false]);
  assert.deepEqual(fails.refusals.map(({ host, port }) => `${host} ${port}`).sort(), ['1.1.1.1 443', '1.1.1.1 null', '9.9.9.9 123']);
});

test('with the bridge on, everything goes through it', async (t) => {
  const bridge = new FakeBridge();
  const { ask, find, fetch, program, refusals } = setUp(t, { bridge });
  const address = await find('Example.com');
  assert.equal(address, '93.184.216.34');
  assert.equal(await fetch(address, 443), 'bridge 93.184.216.34 443');
  // Also port 80, which would go to Scry otherwise.
  assert.equal(await fetch(address, 80), 'bridge 93.184.216.34 80');
  assert.deepEqual((await ask('example.com', TYPE.AAAA)), { id: 7, code: CODE.ok, isCut: false, records: [] });
  assert.equal((await ask('missing.example.com')).code, CODE.noSuchName);
  assert.equal((await ask('missing.example.com', TYPE.AAAA)).code, CODE.noSuchName);
  assert.equal((await ask('broken.example.com')).code, CODE.failure);
  assert.equal((await ask('many.example.com')).records.length, 2);
  assert.equal(decode(await program.query('1.1.1.1', 123, encode('time'))), '1.1.1.1 time');
  await assert.rejects(fetch('1.1.1.1', 1), { code: 'ECONNREFUSED' });
  await assert.rejects(program.query('1.1.1.1', 1, encode('time')), { code: 'ECONNREFUSED' });
  // A name is looked up once, although programs ask for IPv4 and IPv6.
  assert.equal(bridge.asked.filter((question) => question === 'lookup example.com').length, 1);
  assert.equal((await ask('example.com', TYPE.MX)).code, CODE.ok);
  assert.ok(bridge.asked.includes('query'));
  assert.deepEqual(refusals, []);
});

test('the gateway says what carries something to the outside', async (t) => {
  const here = { address: '172.18.0.2', port: 40000 };
  const ask = async (options: GatewayOptions) => {
    const { gossamer, gateway } = setUp(t, options);
    await gateway.openPorts.publish('two', [{ containerPort: 80, hostPort: 8080, hostAddress: '', protocol: 'tcp' }]);
    const carriers: Record<string, Carrier> = {};
    const common = (what: string, address: string, port: number) => {
      carriers[what] = null;
      const carriedBy = (carrier: Carrier) => void (carriers[what] = carrier);
      return { container: 'one', from: here, to: { address, port }, name: null, carriedBy, refuse: () => {} };
    };
    const connect = (what: string, address: string, port: number) => gossamer.outside!.connection({
      ...common(what, address, port), signal: new AbortController().signal, accept: () => createConnection(here, { address, port })[0],
    });
    connect('web', '93.184.216.34', 80);
    connect('database', '93.184.216.34', 5432);
    connect('scry', SCRY_ADDRESS, 80);
    connect('a published port', HOST_ADDRESS, 8080);
    gossamer.outside!.datagram({ ...common('packet', '93.184.216.34', 53), data: encode('x'), reply: () => {} });
    // It finds out first whether the bridge works.
    await sleep(10);
    return carriers;
  };
  assert.deepEqual(await ask({}), { web: 'scry', database: null, scry: 'scry', 'a published port': null, packet: null });
  const bridge = 'cauldron-bridge';
  assert.deepEqual(await ask({ bridge: new FakeBridge() }), { web: bridge, database: bridge, scry: 'scry', 'a published port': null, packet: bridge });
});

test('without a network on this PC, containers reach each other, and the user learns why the rest fails', async (t) => {
  const { ask, find, refusals } = setUp(t, { bridge: new FakeBridge() });
  assert.equal((await ask('far.example.com')).code, CODE.failure);
  assert.equal((await ask('far.example.com', TYPE.AAAA)).code, CODE.failure);
  assert.equal(await find('db'), '172.18.0.3');
  const [refusal, ...others] = refusals;
  assert.deepEqual([refusal?.reason, refusal?.message, refusal?.advice], ['noNetwork', 'This app could not reach far.example.com.', 'No name server answers. Does this PC have a network?']);
  assert.deepEqual(others, []);
});

test('with the bridge off, port 80 goes to Scry, and the rest fails with a reason', async (t) => {
  const { ask, find, fetch, refusals, program } = setUp(t);
  const debian = await find('deb.debian.org');
  assert.match(debian, /^198\.18\./);
  assert.equal(await find('deb.debian.org'), debian);
  assert.equal(await fetch(debian, 80, 'GET /'), 'scry deb.debian.org 80 GET /');
  assert.equal(await fetch('1.1.1.1', 80), 'scry 1.1.1.1 80 ');
  assert.deepEqual(await ask('api.stripe.com', TYPE.AAAA), { id: 7, code: CODE.ok, isCut: false, records: [] });
  assert.equal((await ask(`${debian.split('.').reverse().join('.')}.in-addr.arpa`, TYPE.PTR)).records[0]!.data, 'deb.debian.org');
  assert.deepEqual(refusals, []);

  const stripe = await find('api.stripe.com');
  assert.notEqual(stripe, debian);
  await assert.rejects(fetch(stripe, 443), { code: 'ENETUNREACH' });
  await assert.rejects(fetch(stripe, 443), { code: 'ENETUNREACH' });
  assert.deepEqual(refusals, [
    {
      container: 'one',
      host: 'api.stripe.com',
      port: 443,
      reason: 'bridgeOff',
      blocked: null,
      message: 'This app tried to reach api.stripe.com.',
      advice: 'Turn on cauldron-bridge to allow it.',
    },
  ]);
  const says = async (action: Promise<unknown>) => {
    await assert.rejects(action, { code: 'ENETUNREACH' });
    const { message, advice } = (refusals as Refusal[]).at(-1)!;
    return `${message} ${advice}`;
  };
  assert.equal(await says(fetch(await find('db.example.com'), 5432)), 'This app tried to reach db.example.com on port 5432. Turn on cauldron-bridge to allow it.');
  assert.equal(await says(fetch('9.9.9.9', 53)), 'This app tried to reach 9.9.9.9 on port 53. Turn on cauldron-bridge to allow it.');
  assert.equal(
    await says(fetch('192.168.1.10', 80)),
    'This app tried to reach 192.168.1.10, which is a private address. To allow it, turn on cauldron-bridge, started with --allow 192.168.1.10.',
  );
  assert.equal(
    await says(fetch(await find('host.docker.internal'), 80)),
    'This app tried to reach this PC (host.docker.internal). To allow it, turn on cauldron-bridge, started with --allow 127.0.0.1.',
  );
  assert.equal(await says(program.query(await find('pool.ntp.org'), 123, encode('time'))), 'This app tried to reach pool.ntp.org on port 123. Turn on cauldron-bridge to allow it.');
});

test('names that are not on the internet do not exist without the bridge', async (t) => {
  const { ask, refusals } = setUp(t);
  for (const name of ['printer.local', 'metadata.google.internal', 'foo.test']) {
    for (const type of [TYPE.A, TYPE.AAAA, TYPE.SRV]) assert.equal((await ask(name, type)).code, CODE.noSuchName, `${name} ${type}`);
  }
  assert.deepEqual(refusals, []);
});

test('service discovery without the bridge only warns when the client does not fall back to the plain name', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { ask, refusals, gossamer, gateway } = setUp(t);
  const askTwo = async (name: string, type: number = TYPE.A) =>
    readReply(await gossamer.program('two').query('127.0.0.11', 53, writeQuery(name, type, { id: 8 })));

  // Any service prefix that falls back to the plain name stays quiet, not only apt's `_http._tcp.`.
  for (const [service, host] of [
    ['_http._tcp.deb.debian.org', 'deb.debian.org'],
    ['_HTTP._TCP.archive.ubuntu.com', 'archive.ubuntu.com'],
    ['_caldavs._tcp.calendar.example.com', 'calendar.example.com'],
  ]) {
    assert.equal((await ask(service, TYPE.SRV)).code, CODE.noSuchName, service);
    assert.equal((await ask(host, TYPE.A)).code, CODE.ok, host);
  }
  t.mock.timers.tick(600);
  assert.deepEqual(refusals, []);

  // Service lookups with no fallback warn, including `_http._tcp.` and database SRV records.
  assert.equal((await ask('_mongodb._tcp.cluster0.example.mongodb.net', TYPE.SRV)).code, CODE.noSuchName);
  assert.equal((await ask('_http._tcp.srv-only.example.com', TYPE.SRV)).code, CODE.noSuchName);
  // Another container's plain lookup must not silence the first container's service failure.
  assert.equal((await ask('_grpc._tcp.api.example.com', TYPE.SRV)).code, CODE.noSuchName);
  assert.equal((await askTwo('api.example.com', TYPE.A)).code, CODE.ok);
  assert.deepEqual(refusals, []);
  t.mock.timers.tick(600);
  assert.deepEqual(
    refusals.map(({ host }) => host),
    ['cluster0.example.mongodb.net', 'srv-only.example.com', 'api.example.com'],
  );

  // Turning on the bridge or closing the gateway drops pending service notices.
  assert.equal((await ask('_imap._tcp.mail.example.com', TYPE.SRV)).code, CODE.noSuchName);
  gateway.bridgeAnswers();
  t.mock.timers.tick(600);
  assert.equal(refusals.length, 3);
  assert.equal((await ask('_ldap._tcp.dir.example.com', TYPE.SRV)).code, CODE.noSuchName);
  gateway.close();
  t.mock.timers.tick(600);
  assert.equal(refusals.length, 3);
});

test('Scry has a name and an address of its own, with the bridge and without', async (t) => {
  for (const bridge of [null, new FakeBridge()]) {
    const { find, fetch, gossamer } = setUp(t, { bridge });
    assert.equal(await find('scry'), SCRY_ADDRESS);
    assert.equal(await fetch(SCRY_ADDRESS, 80, 'GET /https/x/'), 'scry undefined 80 GET /https/x/');
    await assert.rejects(fetch(SCRY_ADDRESS, 443), { code: 'ECONNREFUSED' });
    // Names of containers are the user's business.
    gossamer.join('two', { ...NETWORK, address: '172.18.0.9', prefixLength: 16, gateway: null, mac: '', names: ['scry'] });
    assert.equal(await find('scry'), '172.18.0.9');
  }
});

test('the user learns why the bridge or a site refused', async (t) => {
  const { gateway, ask, fetch, refusals } = setUp(t, { bridge: new FakeBridge() });
  await assert.rejects(fetch('10.0.0.5', 80), { code: 'EHOSTUNREACH' });
  await assert.rejects(fetch(HOST_ADDRESS, 5432), { code: 'EHOSTUNREACH' });
  const answer = await ask('router.example.com', TYPE.A, 1232);
  assert.equal(answer.code, CODE.ok);
  assert.deepEqual(answer.records, []);
  assert.deepEqual(refusals.map(({ message, advice, reason }) => `${reason}: ${message} ${advice}`), [
    'blocked: This app tried to reach 10.0.0.5, which is a private address. To allow it, start cauldron-bridge with --allow 10.0.0.5.',
    'blocked: This app tried to reach this PC (host.docker.internal) on port 5432. To allow it, start cauldron-bridge with --allow 127.0.0.1.',
    'blocked: This app tried to reach router.example.com (10.0.0.5), which is a private address. To allow it, start cauldron-bridge with --allow 10.0.0.5.',
  ]);
  // The user hears it once, and again after the bridge has started again.
  await assert.rejects(fetch('10.0.0.5', 80));
  assert.equal(refusals.length, 3);
  gateway.bridgeAnswers();
  await assert.rejects(fetch('10.0.0.5', 80));
  assert.equal(refusals.length, 4);
  const other = setUp(t);
  await other.fetch(await other.find('deb.debian.org'), 80, 'closed site');
  assert.equal(other.refusals[0]?.message, 'This app tried to load something from deb.debian.org that web pages may not read.');
});

test('an address from the time without the bridge still leads to its name', async (t) => {
  const { gateway, find, fetch, program } = setUp(t);
  const [address, missing] = [await find('example.com'), await find('missing.example.com')];
  const bridge = new FakeBridge();
  gateway.bridge = bridge;
  assert.equal(await fetch(address, 443), 'bridge 93.184.216.34 443');
  assert.equal(decode(await program.query(address, 123, encode('time'))), '93.184.216.34 time');
  await assert.rejects(fetch(missing, 443), { code: 'EHOSTUNREACH' });
  assert.equal(await find('example.com'), '93.184.216.34');
  // The bridge has stopped, but the user has not turned it off.
  bridge.isUp = false;
  assert.equal(await fetch(await find('example.com'), 80), 'scry example.com 80 ');
  // Also after the machine was saved and loaded.
  const loaded = setUp(t);
  loaded.gateway.restore(gateway.save());
  assert.equal(await loaded.fetch(address, 80), 'scry example.com 80 ');
});

test('placeholders are used again when there are no more', () => {
  const names = new Placeholders();
  const first = names.addressOf('first.example')!;
  const second = names.addressOf('second.example')!;
  assert.equal(first, '198.18.0.16');
  for (let i = 0; i < 0x20000 - 18; i++) names.addressOf(`${i}.example`, `container ${i % 9}`);
  assert.equal(names.nameOf('198.19.255.255'), `${0x20000 - 19}.example`);
  assert.equal(names.nameOf(first), 'first.example');
  assert.equal(names.addressOf('new.example'), first);
  assert.equal(names.nameOf(first), 'new.example');
  assert.equal(names.nameOf(second), 'second.example');
  assert.equal(names.nameOf('198.18.0.1'), null);
  assert.equal(names.nameOf('1.1.1.1'), null);
});

test('one container cannot take away the names of the others', () => {
  const names = new Placeholders();
  const address = names.addressOf('api.stripe.com', 'shop')!;
  const wanted = Array.from({ length: 0x20000 }, (_, i) => names.addressOf(`${i}.example`, 'hostile'));
  assert.equal(names.nameOf(address), 'api.stripe.com');
  assert.equal(wanted.filter((address) => address !== null).length, 16384);
  // It keeps what it has, and others go on.
  assert.equal(names.addressOf('0.example', 'hostile'), wanted[0]);
  assert.equal(names.nameOf(names.addressOf('hooks.stripe.com', 'shop')!), 'hooks.stripe.com');
  // Going back does not help either.
  const later = new Placeholders();
  later.restore(names.save());
  assert.equal(later.addressOf('another.example', 'hostile'), null);
  assert.equal(later.nameOf(address), 'api.stripe.com');
});

test('a hostile name does not become a link, and a port scan does not flood the user', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { ask, program, refusals } = setUp(t);
  await ask('_x._tcp.[Details](command:evil?1)', TYPE.SRV);
  t.mock.timers.tick(600);
  assert.equal(refusals[0]!.message, 'This app tried to reach ?Details??command:evil?1?.');
  for (let i = 0; i < 1000; i++) await assert.rejects(program.connect(`8.8.${i >> 8}.${i & 255}`, 443));
  assert.equal(refusals.length, 50);
});

const port = (hostPort: number, containerPort: number, protocol: 'tcp' | 'udp' = 'tcp') => ({ protocol, containerPort, hostAddress: '0.0.0.0', hostPort, fixed: true });

test('published ports open on the PC', async (t) => {
  const bridge = new FakeBridge();
  const { gateway, gossamer } = setUp(t, { bridge });
  gossamer.program('two').listen(80, async (connection) => say(connection, `hello ${await readAll(connection)}`));
  gossamer.program('two').receive(53, (data, reply) => reply(encode(`answer to ${decode(data)}`)));
  await gateway.openPorts.publish('two', [port(8080, 80), port(5353, 53, 'udp')]);
  assert.deepEqual([...bridge.open.keys()], ['127.0.0.1:8080', '127.0.0.1:5353']);

  const [visitor, there] = createConnection({ address: '127.0.0.1', port: 1 }, { address: '127.0.0.1', port: 8080 });
  bridge.open.get('127.0.0.1:8080')!.accept(there);
  await say(visitor, 'visitor');
  assert.equal(await readAll(visitor), 'hello visitor');

  const answers: string[] = [];
  const flow: DatagramFlow = { onData: null, send: (data) => answers.push(decode(data)), close: () => {} };
  bridge.open.get('127.0.0.1:5353')!.acceptFlow(flow, { address: '127.0.0.1', port: 9 });
  flow.onData!(encode('one'));
  assert.deepEqual(answers, ['answer to one']);

  gateway.openPorts.end('two');
  assert.equal(bridge.open.size, 0);
});

test('previews see the published TCP ports, with the bridge and without', async (t) => {
  let changes = 0;
  const { gateway, gossamer } = setUp(t, { onPorts: (isMoved) => void (isMoved && changes++) });
  gossamer.program('two').listen(80, async (connection) => say(connection, 'hello'));
  await gateway.openPorts.publish('one', []);
  assert.equal(changes, 0);
  await gateway.openPorts.publish('two', [port(8080, 80), port(53, 53, 'udp'), port(3000, 81)]);
  assert.deepEqual(gateway.openPorts.numbers(), [3000, 8080]);
  assert.equal(await readAll(await gateway.openPorts.connect(8080)!), 'hello');
  await assert.rejects(gateway.openPorts.connect(3000)!, { code: 'ECONNREFUSED' });
  assert.equal(gateway.openPorts.connect(53), null);
  gateway.openPorts.end('one');
  gateway.openPorts.end('two');
  assert.equal(changes, 2);
  assert.deepEqual(gateway.openPorts.numbers(), []);
  assert.equal(gateway.openPorts.connect(8080), null);
});

test('at the address of this PC, containers reach what others publish, without the bridge', async (t) => {
  const { gateway, gossamer, program, refusals, fetch } = setUp(t);
  gossamer.program('two').listen(80, async (connection) => say(connection, `hello ${await readAll(connection)}`));
  gossamer.program('two').receive(53, (data, reply) => reply(encode(`answer to ${decode(data)}`)));
  await gateway.openPorts.publish('two', [port(8080, 80), port(3000, 81), port(5353, 53, 'udp')]);
  // The gateway of a container's network is the PC as well.
  for (const address of [HOST_ADDRESS, '172.18.0.1']) {
    assert.equal(await fetch(address, 8080, 'neighbour'), 'hello neighbour');
    await assert.rejects(program.connect(address, 3000), { code: 'ECONNREFUSED' });
    assert.equal(decode(await program.query(address, 5353, encode('question'))), 'answer to question');
    assert.equal(await gateway.ping({ container: 'one', address, name: null }), true);
  }
  assert.equal(refusals.length, 0);

  // Everything else on this PC still needs the bridge.
  await assert.rejects(program.connect('172.18.0.1', 5432), { code: 'ENETUNREACH' });
  assert.equal(refusals[0]!.host, 'host.docker.internal');
  assert.match(refusals[0]!.advice, /--allow 127\.0\.0\.1/);
  const bridge = new FakeBridge();
  gateway.bridge = bridge;
  await assert.rejects(program.connect('172.18.0.1', 5432));
  assert.deepEqual(bridge.asked, [`connect ${HOST_ADDRESS} 5432`]);
});

test('a port outside an environment gives readable advice without owner names', async (t) => {
  const { gateway } = setUp(t, { askForPort: async () => ({ may: false }) });
  const refusal = await gateway.refusal('one', 'two', 8080);
  assert.match(refusal!.message, /a container without an environment/);
  assert.match(refusal!.advice, /in this environment/);
  assert.match(refusal!.advice, /click the environment name/);
});

test('what another project publishes is not there, whatever way a program takes', async (t) => {
  const bridge = new FakeBridge();
  Object.assign(bridge.names, { 'here.example.com': ['127.0.0.1'], 'anywhere.example.com': ['0.0.0.0'] });
  const asked: string[] = [];
  let may: boolean | null = false;
  const askForPort = async (container: string, other: string, port: number) => {
    asked.push(`${container} ${other} ${port}`);
    if (may === null) throw new Error('The engine does not answer');
    return may ? { may } : { may, project: 'shop', owner: 'blog' };
  };
  const { gateway, gossamer, program, refusals, fetch, find } = setUp(t, { askForPort });
  const { openPorts } = gateway;
  gossamer.program('two').listen(80, async (connection) => say(connection, `hello ${await readAll(connection)}`));
  gossamer.program('two').listen(9229, async (connection) => say(connection, 'debugger'), '127.0.0.1');
  gossamer.program('two').receive(53, (data, reply) => reply(encode(`answer to ${decode(data)}`)));
  await openPorts.publish('two', [port(8080, 80), port(5353, 53, 'udp')]);
  openPorts.follow('two');
  await settle(openPorts);
  gossamer.shareLoopback('one', true);
  // Without the bridge, nobody knows yet where these names lead. A program can keep the address it got.
  const names = [await find('here.example.com'), await find('anywhere.example.com')];
  for (const name of names) assert.doesNotMatch(name, /^(127|0)\./);
  gateway.bridge = bridge;
  await settle(openPorts);
  const direct = [HOST_ADDRESS, '172.18.0.1', '127.0.0.1'];
  bridge.asked.length = 0;

  // The debugger is open on the PC as well, and this bridge would connect to it.
  for (const number of [8080, 9229]) {
    for (const address of [...direct, ...names]) await assert.rejects(program.connect(address, number), { code: 'ECONNREFUSED' }, `${address} ${number}`);
  }
  for (const address of [HOST_ADDRESS, '172.18.0.1', ...names]) {
    await assert.rejects(program.query(address, 5353, encode('question')), { code: 'ECONNREFUSED' }, address);
  }
  assert.deepEqual(bridge.asked.filter((what) => !what.startsWith('lookup')), [], 'nothing has gone out');
  assert.ok(asked.every((what) => what.startsWith('one two ')));
  const [first] = refusals;
  assert.deepEqual([first!.reason, first!.project, first!.port, first!.message, first!.advice], [
    'otherProject', 'shop', 8080, 'This app tried to reach port 8080 of this PC, which blog publishes.', 'To allow it, click shop at the top left, then Access.',
  ]);

  // Nobody knows whose it is.
  may = null;
  await assert.rejects(program.connect(HOST_ADDRESS, 8080), { code: 'ECONNREFUSED' });
  // The same ways work for whoever may.
  may = true;
  for (const address of direct) assert.equal(await fetch(address, 8080, 'neighbour'), 'hello neighbour');
  assert.equal(decode(await program.query(HOST_ADDRESS, 5353, encode('question'))), 'answer to question');
  // This one goes out of the browser and comes back.
  assert.equal(await fetch(names[0]!, 8080), 'bridge 127.0.0.1 8080');
  // Its own ports are nobody else's business.
  asked.length = 0;
  program.listen(4000, async (connection) => say(connection, 'my own'));
  await openPorts.publish('one', [port(4000, 4000)]);
  assert.equal(await fetch(HOST_ADDRESS, 4000), 'my own');
  assert.deepEqual(asked, []);
});

test('a program waits for as long as a person thinks about its port, and nobody has to answer when it is gone', async (t) => {
  const waiting: { answer: (answer: { may: boolean; asks?: boolean }) => void; signal?: AbortSignal }[] = [];
  const askForPort = (_container: string, _other: string, _port: number, signal?: AbortSignal) => new Promise<{ may: boolean; asks?: boolean }>((answer) => waiting.push({ answer, signal }));
  const { gateway: { openPorts }, gossamer, program, refusals, fetch } = setUp(t, { askForPort });
  gossamer.program('two').listen(80, async (connection) => say(connection, `hello ${await readAll(connection)}`));
  await openPorts.publish('two', [port(8080, 80)]);
  const text = fetch(HOST_ADDRESS, 8080, 'neighbour');
  while (!waiting.length) await new Promise((resolve) => setTimeout(resolve));
  waiting[0]!.answer({ may: true });
  assert.equal(await text, 'hello neighbour');

  // Whoever has just said no does not need a notice about it.
  const refused = assert.rejects(program.connect(HOST_ADDRESS, 8080), { code: 'ECONNREFUSED' });
  while (waiting.length < 2) await new Promise((resolve) => setTimeout(resolve));
  waiting[1]!.answer({ may: false, asks: true });
  await refused;

  const end = new AbortController();
  const connected = program.connect(HOST_ADDRESS, 8080, end.signal);
  while (waiting.length < 3) await new Promise((resolve) => setTimeout(resolve));
  end.abort();
  await assert.rejects(connected);
  assert.equal(waiting[2]!.signal?.aborted, true);
  waiting[2]!.answer({ may: false, asks: true });
  assert.deepEqual(refusals, []);
});

test('if the PC does not give a port that somebody has chosen, it is only in previews', async (t) => {
  const bridge = new FakeBridge();
  bridge.forbidden.add(80);
  bridge.used.add(3000);
  const { gateway: { openPorts }, gossamer, refusals } = setUp(t, { bridge });
  gossamer.program('two').listen(8000, async (connection) => say(connection, 'hello'));
  await openPorts.publish('two', [80, 3000, 8080].map((number) => port(number, 8000)));
  const states = () => openPorts.list().map(({ hostPort, onThisPc }) => `${hostPort} ${onThisPc}`);
  assert.deepEqual(states(), ['80 off', '3000 inUse', '8080 open']);
  for (const number of [80, 3000]) assert.equal(await readAll(await openPorts.connect(number)!), 'hello');
  assert.deepEqual(refusals.map(({ port, reason, message }) => [port, reason, message]), [
    [80, 'portInUse', 'Port 80 did not open on this PC, because the system does not allow it.'],
    [3000, 'portInUse', 'Port 3000 did not open on this PC, because another program uses it.'],
  ]);
  // The other program stops.
  bridge.used.delete(3000);
  openPorts.tryAgain();
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(states(), ['80 off', '3000 open', '8080 open']);
  assert.equal(refusals.length, 2);
});

test('the engine hears if the PC does not give a port that it has picked itself', async (t) => {
  const bridge = new FakeBridge();
  bridge.used.add(49153);
  bridge.forbidden.add(49154);
  const { gateway: { openPorts }, refusals } = setUp(t, { bridge });
  for (const number of [49153, 49154]) {
    const picked = { ...port(number, 80), fixed: false };
    await assert.rejects(openPorts.publish('two', [port(8081, 81), picked]), { code: 'EADDRINUSE', kind: 'portInUse', port: number });
    assert.equal(bridge.open.size, 0);
  }
  assert.deepEqual(refusals, []);
});

test('ports open when the bridge is turned on, and close with it', async (t) => {
  const { gateway, refusals } = setUp(t);
  await gateway.openPorts.publish('two', [port(8080, 80), port(8081, 81)]);
  const bridge = new FakeBridge();
  bridge.used.add(8081);
  // It is still connecting.
  const up = Promise.withResolvers<void>();
  bridge.up = up.promise;
  bridge.isUp = false;
  gateway.bridge = bridge;
  await gateway.openPorts.publish('one', [port(3000, 3000)]);
  assert.equal(bridge.open.size, 0);
  bridge.isUp = true;
  up.resolve();
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual([...bridge.open.keys()], ['127.0.0.1:8080', '127.0.0.1:3000']);
  assert.deepEqual(refusals.map(({ message }) => message), ['Port 8081 did not open on this PC, because another program uses it.']);
  gateway.bridge = null;
  assert.equal(bridge.open.size, 0);
});

test('everything that listens in a container that somebody works in is open', async (t) => {
  const bridge = new FakeBridge();
  let changes = 0;
  const { gateway, gossamer } = setUp(t, { bridge, onPorts: (isMoved) => void (isMoved && changes++) });
  const { openPorts } = gateway;
  const one = gossamer.program('one');
  const hello = (name: string) => async (connection: Connection) => say(connection, `hello from ${name}`);
  const stop = one.listen(5173, hello('one'), '127.0.0.1');
  one.receive(5353, () => {});
  assert.deepEqual(openPorts.list(), []);
  openPorts.follow('one');
  const [opened] = await settle(openPorts);
  assert.deepEqual(opened, { container: 'one', port: 5173, hostPort: 5173, openedBy: 'program', onThisPc: 'open' });
  assert.deepEqual([...bridge.open.keys()], ['127.0.0.1:5173']);

  // From this PC, also to a server that only expects local clients.
  const [outer, visitor] = createConnection({ address: '127.0.0.1', port: 1 }, { address: '127.0.0.1', port: 5173 });
  bridge.open.get('127.0.0.1:5173')!.accept(outer);
  assert.equal(await readAll(visitor), 'hello from one');
  assert.equal(await readAll(await openPorts.connect(5173)!), 'hello from one');

  // Somebody works in another container at the same time, with the same tool.
  gossamer.program('two').listen(5173, hello('two'));
  openPorts.follow('two');
  assert.deepEqual((await settle(openPorts)).map(({ container, hostPort }) => `${container} ${hostPort}`), ['one 5173', 'two 5174']);
  assert.equal(await readAll(await openPorts.connect(5174)!), 'hello from two');

  // The program starts again. In between, a preview waits, and the port on this PC is free.
  stop();
  assert.deepEqual((await settle(openPorts)).map(({ hostPort }) => hostPort), [5174]);
  assert.deepEqual([...bridge.open.keys()], ['127.0.0.1:5174']);
  assert.deepEqual(openPorts.numbers(), [5173, 5174]);
  await assert.rejects(openPorts.connect(5173)!, { code: 'ECONNREFUSED' });
  one.listen(5173, hello('one again'));
  await settle(openPorts);
  assert.equal(await readAll(await openPorts.connect(5173)!), 'hello from one again');

  const before = changes;
  openPorts.end('one');
  assert.equal(changes, before + 1);
  assert.deepEqual(openPorts.numbers(), [5174]);
  // It runs again, and nobody has said that somebody works in it.
  one.listen(8000, () => {});
  assert.deepEqual((await settle(openPorts)).map(({ hostPort }) => hostPort), [5174]);
  openPorts.end('two');
  assert.deepEqual([openPorts.numbers(), bridge.open.size], [[], 0]);
});

test('a published number belongs to whoever has published it', async (t) => {
  const bridge = new FakeBridge();
  const { gateway: { openPorts }, gossamer, refusals } = setUp(t, { bridge });
  const list = async () => (await settle(openPorts)).map(({ container, port, hostPort, openedBy }) => `${container} ${port} at ${hostPort} by ${openedBy}`);
  gossamer.program('one').listen(3000, () => {});
  openPorts.follow('one');
  assert.deepEqual(await list(), ['one 3000 at 3000 by program']);
  await openPorts.publish('two', [port(3000, 80)]);
  assert.deepEqual(await list(), ['two 80 at 3000 by settings', 'one 3000 at 3001 by program']);

  // What somebody has published is not open a second time.
  openPorts.follow('two');
  gossamer.program('two').listen(80, () => {});
  gossamer.program('two').listen(9229, () => {}, '127.0.0.1');
  assert.deepEqual(await list(), ['two 80 at 3000 by settings', 'one 3000 at 3001 by program', 'two 9229 at 9229 by program']);

  // Another program on this PC has it. Nobody has to hear that, because nobody has asked for this number.
  bridge.used.add(4000);
  gossamer.program('one').listen(4000, () => {});
  const stateOf = async (number: number) => (await settle(openPorts)).find(({ hostPort }) => hostPort === number)?.onThisPc;
  assert.equal(await stateOf(4000), 'inUse');
  assert.deepEqual(refusals, []);
  bridge.used.delete(4000);
  openPorts.tryAgain();
  assert.equal(await stateOf(4000), 'open');
});

test('a port that somebody has asked for is open until they close it, or the container is gone', async (t) => {
  const bridge = new FakeBridge();
  const { gateway: { openPorts }, gossamer } = setUp(t, { bridge });
  const list = async () => (await settle(openPorts)).map(({ container, port, hostPort, openedBy }) => `${container} ${port} at ${hostPort} by ${openedBy}`);
  const one = gossamer.program('one');
  one.listen(3000, () => {});
  // Nothing listens there yet. A preview can already wait for it.
  assert.equal(openPorts.request('one', 5432), 5432);
  assert.deepEqual([openPorts.list(), openPorts.numbers()], [[], [5432]]);
  const stop = one.listen(5432, async (connection) => say(connection, 'ready'), '127.0.0.1');
  assert.deepEqual(await list(), ['one 5432 at 5432 by request']);
  assert.equal(await readAll(await openPorts.connect(5432)!), 'ready');
  assert.equal(openPorts.connect(3000), null);

  // It is there for other containers, too, like a published one. Somebody works in this one.
  gossamer.shareLoopback('two', true);
  for (const address of ['127.0.0.1', '192.168.65.254']) {
    assert.equal(await readAll(await gossamer.program('two').connect(address, 5432)), 'ready');
  }

  // The container starts again.
  stop();
  openPorts.end('one');
  assert.deepEqual([openPorts.numbers(), bridge.open.size], [[], 0]);
  one.listen(5432, () => {});
  assert.deepEqual(await list(), ['one 5432 at 5432 by request']);
  openPorts.takeBack('one', 5432);
  assert.deepEqual([openPorts.list(), openPorts.numbers(), bridge.open.size], [[], [], 0]);

  // Where somebody works, it only becomes one of the others.
  openPorts.follow('one');
  openPorts.request('one', 5432);
  assert.deepEqual(await list(), ['one 3000 at 3000 by program', 'one 5432 at 5432 by request']);
  openPorts.takeBack('one', 5432);
  assert.deepEqual(await list(), ['one 3000 at 3000 by program', 'one 5432 at 5432 by program']);

  await openPorts.publish('two', [port(8080, 80)]);
  assert.equal(openPorts.request('two', 80), 8080);
});

test('what somebody has asked for in an earlier machine opens again, at the same number', async (t) => {
  const { gateway: { openPorts }, gossamer } = setUp(t);
  openPorts.requestAgain([{ container: 'one', port: 80, hostPort: 8080 }, { container: 'nobody', port: 80, hostPort: 80 }]);
  gossamer.program('one').listen(80, () => {});
  const list = async () => (await settle(openPorts)).map(({ container, hostPort }) => `${container} ${hostPort}`);
  assert.deepEqual(await list(), ['one 8080']);
  // Somebody has published this number, and the next time it is free again.
  await openPorts.publish('two', [port(8080, 80)]);
  assert.deepEqual(await list(), ['two 8080', 'one 8081']);
  openPorts.end('two');
  openPorts.end('one');
  gossamer.program('one').listen(81, () => {});
  assert.deepEqual(await list(), ['one 8080']);
  openPorts.forget('one');
  gossamer.program('one').listen(82, () => {});
  assert.deepEqual(await list(), []);
});

test('where somebody works, localhost also has what others publish', async (t) => {
  const { gateway: { openPorts }, gossamer, fetch, program, refusals } = setUp(t);
  gossamer.program('two').listen(80, async (connection) => say(connection, `hello ${await readAll(connection)}`));
  gossamer.program('two').listen(9229, () => {}, '127.0.0.1');
  await openPorts.publish('two', [port(3000, 80)]);
  await assert.rejects(program.connect('127.0.0.1', 3000), { code: 'ECONNREFUSED' });
  gossamer.shareLoopback('one', true);
  assert.equal(await fetch('127.0.0.1', 3000, 'neighbour'), 'hello neighbour');
  // Its own programs come first.
  program.listen(3000, async (connection) => say(connection, 'my own'));
  assert.equal(await fetch('127.0.0.1', 3000), 'my own');

  // Somebody works in the other one too. Its debugger is only open for them.
  openPorts.follow('two');
  assert.deepEqual((await settle(openPorts)).map(({ hostPort }) => hostPort), [3000, 9229]);
  for (const address of ['127.0.0.1', '172.18.0.1']) await assert.rejects(program.connect(address, 9229));
  await assert.rejects(program.connect('127.0.0.1', 5432), { code: 'ECONNREFUSED' });
  assert.deepEqual(refusals.map(({ host }) => host), ['host.docker.internal']);
});

test('programs that listen on many ports, or only for a moment, do not disturb anybody', async (t) => {
  let changes = 0;
  const { gateway: { openPorts }, gossamer } = setUp(t, { onPorts: (isMoved) => void (isMoved && changes++) });
  openPorts.follow('one');
  const one = gossamer.program('one');
  for (let port = 32_768; port < 33_000; port++) one.listen(port, () => {})();
  assert.deepEqual([await settle(openPorts), changes], [[], 0]);
  for (let port = 2000; port < 2100; port++) one.listen(port, () => {});
  assert.deepEqual([(await settle(openPorts)).length, changes], [50, 1]);
});

test('an earlier moment has the ports of its time', async (t) => {
  const bridge = new FakeBridge();
  const { gateway, gossamer } = setUp(t, { bridge });
  const { openPorts } = gateway;
  const stop = gossamer.program('one').listen(5173, () => {});
  openPorts.follow('one');
  openPorts.request('two', 1455);
  await openPorts.publish('two', [port(8080, 80)]);
  const list = async () => (await settle(openPorts)).map(({ container, hostPort }) => `${container} ${hostPort}`);
  assert.deepEqual(await list(), ['one 5173', 'two 8080']);
  const moment = structuredClone(gateway.save());

  stop();
  openPorts.end('two');
  gossamer.program('two').listen(1455, () => {});
  gossamer.program('one').listen(3000, () => {});
  assert.deepEqual(await list(), ['two 1455', 'one 3000']);
  gateway.restore(moment);
  assert.deepEqual(await list(), ['two 1455', 'one 3000', 'two 8080']);
  assert.deepEqual([...bridge.open.keys()].sort(), ['127.0.0.1:1455', '127.0.0.1:3000', '127.0.0.1:8080']);
});
