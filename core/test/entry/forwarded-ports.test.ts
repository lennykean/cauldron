// A requested forward outlives the program listening on it.
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { CauldronClient, streamOf } from '../../../extension/api-client/src/index.ts';
import { StubGossamer } from '../../../machine/src/gossamer-stub.ts';
import { OpenPorts } from '../../../machine/src/open-ports.ts';
import { Network } from '../../web/network.ts';
import { openStorage } from '../../web/storage-node.ts';

async function setup(t: TestContext) {
  const folder = await mkdtemp(join(tmpdir(), 'cauldron-forwards-'));
  t.after(() => rm(folder, { recursive: true }));
  const storage = await openStorage(folder);
  const opened: number[] = [];
  const start = async (ports?: OpenPorts, failClose = false) => {
    const part = new Network();
    await part.start(storage, {
      useBridge: async () => {},
      openPort: async (container, port) => {
        opened.push(port);
        return ports?.request(container, port) ?? port + 1;
      },
      openPortsAgain: async (requests) => ports?.requestAgain(requests),
      closePort: async (container, port) => {
        if (failClose) {
          failClose = false;
          throw new Error('Cannot undo');
        }
        ports?.takeBack(container, port);
      },
    });
    return new CauldronClient({
      async request({ method, path, body }) {
        const answer = await part.request(method, path, body ?? '');
        return { status: answer.status, headers: {}, body: answer.body ?? streamOf() };
      },
    }).network;
  };
  return { start, opened, storage };
}

test('clients see and remove a saved forward even when nothing listens, also after a restart', async (t) => {
  const { start } = await setup(t);
  const network = await start();
  const changes = (await network.follow()).getReader();
  t.after(() => changes.cancel());
  const request = { container: 'db', port: 5432 };
  assert.deepEqual((await changes.read()).value?.ports, []);
  await network.openPort(request.container, request.port);
  assert.deepEqual((await network.inspect()).requested, [request]);
  assert.deepEqual((await changes.read()).value?.requested, [request]);
  const again = await start();
  assert.deepEqual((await again.inspect()).requested, [request]);
  assert.deepEqual((await again.inspect()).ports, []);
  const next = (await again.follow()).getReader();
  t.after(() => next.cancel());
  assert.deepEqual((await next.read()).value?.requested, [request]);
  await again.closePort(request.container, request.port);
  assert.deepEqual((await next.read()).value?.requested ?? [], []);
  assert.deepEqual((await (await start()).inspect()).requested ?? [], []);
});

test('the limit leaves earlier forwards in place and still allows replacement and removal', async (t) => {
  const { start, opened } = await setup(t);
  const network = await start();
  for (let port = 1; port <= 100; ++port) await network.openPort('web', port);
  await assert.rejects(network.openPort('web', 101), { status: 409 });
  assert.equal(opened.length, 100);
  assert.equal(await network.openPort('web', 1), 2);
  await network.closePort('web', 2);
  assert.equal(await network.openPort('web', 101), 102);
  const saved = (await (await start()).inspect()).requested!;
  assert.equal(saved.length, 100);
  assert.ok(saved.some(({ port }) => port === 1));
  assert.ok(!saved.some(({ port }) => port === 2));
});

function listeners(t: TestContext) {
  const network = new StubGossamer();
  network.addContainer('db', []);
  network.program('db').listen(5432, () => {});
  const ports = new OpenPorts(network, { joinFlows: () => {} });
  t.after(() => ports.close());
  return ports;
}

test('a failed save undoes live and idle adds and preserves earlier forwards on disk', async (t) => {
  const { start, storage } = await setup(t);
  const ports = listeners(t);
  const network = await start(ports);
  await network.openPort('db', 3000);
  const write = storage.write;
  storage.write = (store, at, data) => {
    write(store, at, data.slice(0, 3));
    throw new Error('Disk full');
  };
  for (const port of [5432, 8000]) {
    await assert.rejects(network.openPort('db', port), { status: 500 });
    assert.deepEqual(ports.list(), []);
    assert.deepEqual(ports.numbers(), [3000]);
  }
  assert.deepEqual(await storage.list(), ['ports']);
  const saved = [{ container: 'db', port: 3000 }];
  assert.deepEqual((await network.inspect()).requested, saved);
  assert.deepEqual((await (await start()).inspect()).requested, saved);
});

test('a failed removal leaves the original forward available now and after restart', async (t) => {
  const { start, storage } = await setup(t);
  const ports = listeners(t);
  const network = await start(ports);
  await network.openPort('db', 5432);
  storage.delete = async () => { throw new Error('Delete failed'); };
  await assert.rejects(network.closePort('db', 5432), { status: 500 });
  assert.equal(ports.ownerOf(5432), 'db');
  assert.equal(ports.list()[0]?.openedBy, 'request');
  assert.deepEqual((await (await start(listeners(t))).inspect()).requested, [{ container: 'db', port: 5432 }]);
});

test('if the machine cannot undo an unsaved add, the client sees the error and can still find it', async (t) => {
  const { start, storage } = await setup(t);
  const network = await start(listeners(t), true);
  const flush = storage.flush;
  storage.flush = () => { throw new Error('Flush failed'); };
  await assert.rejects(network.openPort('db', 8000), { status: 500, code: 'forwardRollbackFailed' });
  assert.deepEqual((await network.inspect()).requested, [{ container: 'db', port: 8000, unsaved: true }]);
  assert.deepEqual(await storage.list(), []);
  storage.flush = flush;
  await network.openPort('db', 5432);
  const saved = [{ container: 'db', port: 5432 }];
  assert.deepEqual((await (await start()).inspect()).requested, saved);
  await network.closePort('db', 8000);
  assert.deepEqual((await network.inspect()).requested, saved);
});

test('failed replacement preserves the old file and removes the staged one', async (t) => {
  const { start, storage } = await setup(t);
  const network = await start();
  await network.openPort('db', 3000);
  storage.rename = async () => { throw new Error('Replace failed'); };
  await assert.rejects(network.openPort('db', 5432), { status: 500, message: 'Replace failed' });
  assert.deepEqual(await storage.list(), ['ports']);
  assert.deepEqual((await (await start()).inspect()).requested, [{ container: 'db', port: 3000 }]);
});
