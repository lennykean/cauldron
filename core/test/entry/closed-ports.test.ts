import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { CauldronClient, streamOf } from '../../../extension/api-client/src/index.ts';
import type { OpenPort } from '../../../machine/src/machine.ts';
import { Network } from '../../web/network.ts';
import { openStorage } from '../../web/storage-node.ts';

const port = (hostPort: number, onThisPc: OpenPort['onThisPc'], more: Partial<OpenPort> = {}): OpenPort => ({ container: 'web', port: 80, hostPort, openedBy: 'settings', onThisPc, ...more });
const refusal = (hostPort: number, message: string) => ({ container: 'web', host: 'localhost', port: hostPort, reason: 'portInUse', blocked: null, message, advice: '' }) as const;
const IN_USE = 'Port 8080 did not open on this PC, because another program uses it.';
const FORBIDDEN = 'Port 80 did not open on this PC, because the system does not allow it.';

test('says once why a published port does not lead to the container', () => {
  const network = new Network();
  assert.deepEqual(network.closedPorts(), {});
  // The machine says both, and one can come before the other.
  network.refuse(refusal(8080, IN_USE));
  assert.deepEqual(network.closedPorts(), { web: [IN_USE] });
  network.tellPorts([port(8080, 'inUse'), port(80, 'off')]);
  assert.deepEqual(network.closedPorts(), { web: [IN_USE] });
  network.refuse(refusal(80, FORBIDDEN));
  assert.deepEqual(network.closedPorts(), { web: [IN_USE, FORBIDDEN] });
  network.tellPorts([port(8080, 'open'), port(80, 'open')]);
  assert.deepEqual(network.closedPorts(), {});
});

test('says nothing about ports that nobody has published, and without cauldron-bridge', () => {
  const network = new Network();
  network.tellPorts([port(5173, 'inUse', { openedBy: 'program' }), port(8080, 'off')]);
  assert.deepEqual(network.closedPorts(), {});
});

test('TCP and UDP conflicts on the same number clear independently', () => {
  const network = new Network();
  const tcp = { container: 'web', port: 8080, protocol: 'tcp', why: 'inUse' } as const;
  const udp = { ...tcp, protocol: 'udp' } as const;
  const message = 'Port 8080/udp did not open on this PC, because another program uses it.';
  network.tellPorts([port(8080, 'inUse')], [tcp, udp]);
  assert.deepEqual(network.closedPorts(), { web: [IN_USE, message] });
  network.refuse({ ...refusal(8080, IN_USE), protocol: 'tcp' });
  network.refuse({ ...refusal(8080, message), protocol: 'udp' });
  network.tellPorts([port(8080, 'inUse')], [tcp, udp]);
  assert.deepEqual(network.closedPorts(), { web: [IN_USE, message] });
  network.tellPorts([port(8080, 'inUse')], [tcp]);
  assert.deepEqual(network.closedPorts(), { web: [IN_USE] });
  network.tellPorts([], []);
  assert.deepEqual(network.closedPorts(), {});
});

function client(network: Network) {
  return new CauldronClient({
    async request({ method, path, body }) {
      const answer = await network.request(method, path, body ?? '');
      return { status: answer.status, headers: {}, body: answer.body ?? streamOf() };
    },
  }).network;
}

const ordinary = (index: number) => ({ ...refusal(443, 'Blocked.'), reason: 'blocked', host: `service-${index}` }) as const;

test('active TCP and UDP failures outlive the last 100 refusals until each port opens', async (t) => {
  const network = new Network();
  const api = client(network);
  const tcp = { container: 'web', port: 8080, protocol: 'tcp', why: 'inUse' } as const;
  const udp = { ...tcp, protocol: 'udp', why: 'forbidden' } as const;
  const denied = 'Port 8080/udp did not open on this PC, because the system does not allow it.';
  network.tellPorts([port(8080, 'inUse')], [tcp, udp]);
  network.refuse({ ...refusal(8080, IN_USE), protocol: 'tcp' });
  network.refuse({ ...refusal(8080, denied), protocol: 'udp' });
  const active = (await api.inspect()).refused;
  assert.deepEqual(active.map(({ message }) => message), [IN_USE, denied]);
  for (let index = 0; index < 101; index++) network.refuse(ordinary(index));

  const { refused } = await api.inspect();
  assert.equal(refused.length, 102);
  assert.deepEqual(refused.slice(0, 2), active);
  assert.deepEqual(refused.slice(2).map(({ host }) => host), Array.from({ length: 100 }, (_, i) => ordinary(i + 1).host));
  const changes = (await api.follow()).getReader();
  t.after(() => changes.cancel());
  assert.deepEqual((await changes.read()).value?.refused, refused);
  assert.deepEqual(network.closedPorts(), { web: [IN_USE, denied] });

  network.tellPorts([port(8080, 'open')], [udp]);
  assert.deepEqual((await api.inspect()).refused, refused.slice(1));
  assert.deepEqual((await changes.read()).value?.refused, refused.slice(1));
  assert.deepEqual(network.closedPorts(), { web: [denied] });
  network.tellPorts([port(8080, 'open')], []);
  assert.deepEqual((await api.inspect()).refused, refused.slice(2));
  assert.deepEqual((await changes.read()).value?.refused, refused.slice(2));
  assert.deepEqual(network.closedPorts(), {});
});

test('repeated failures replace only their binding and keep arrival order within a millisecond', async (t) => {
  t.mock.method(Date, 'now', () => 42);
  const network = new Network();
  const api = client(network);
  const first = refusal(8080, IN_USE);
  const replacement = { ...first, protocol: 'tcp', message: 'Updated reason.' } as const;
  const other = { ...first, container: 'other' };
  network.refuse(first);
  network.refuse(other);
  network.refuse(ordinary(1));
  network.refuse(replacement);
  network.refuse(ordinary(2));
  const expected = [other, ordinary(1), replacement, ordinary(2)].map((event) => ({ ...event, time: 42 }));
  assert.deepEqual((await api.inspect()).refused, expected);
  network.tellPorts([port(8080, 'inUse')]);
  assert.deepEqual((await api.inspect()).refused, expected.slice(1));
});

test('changing a live bridge immediately clears only bridge-dependent image access', async t => {
  const folder = await mkdtemp(join(tmpdir(), 'cauldron-bridge-switch-'));
  t.after(() => rm(folder, { recursive: true }));
  const network = new Network();
  const started = Promise.withResolvers<void>();
  const switched = Promise.withResolvers<void>();
  let viaServer = false;
  const first = { url: 'ws://127.0.0.1:1234/', token: 'first' };
  const next = { url: 'ws://127.0.0.1:5678/', token: 'next' };
  await network.start(await openStorage(folder), {
    async useBridge(address) {
      if (address?.url === next.url) {
        started.resolve();
        await switched.promise;
      }
      network.tell({ status: 'on', problem: null, message: 'Connected' });
    },
  }, first, () => viaServer || network.bridgeUp);
  const api = client(network);
  assert.equal((await api.inspect()).canPull, true);
  const changing = network.useBridge(next);
  await started.promise;
  const pending = await api.inspect();
  assert.equal(pending.bridge?.status, 'connecting');
  assert.equal(pending.canPull, false);
  viaServer = true;
  assert.equal((await api.inspect()).canPull, true);
  viaServer = false;
  switched.resolve();
  await changing;
  assert.equal((await api.inspect()).canPull, true);
});

test('connecting clears ordinary refusals and changing the bridge clears port failures', async (t) => {
  const folder = await mkdtemp(join(tmpdir(), 'cauldron-port-refusals-'));
  t.after(() => rm(folder, { recursive: true }));
  const network = new Network();
  await network.start(await openStorage(folder), { useBridge: async () => {} });
  const api = client(network);
  network.refuse(ordinary(1));
  network.tellPorts([port(8080, 'inUse')]);
  network.refuse(refusal(8080, IN_USE));
  network.tell({ status: 'on', problem: null, message: 'Connected' });
  assert.deepEqual((await api.inspect()).refused.map(({ message }) => message), [IN_USE]);

  await api.useBridge(null);
  assert.deepEqual((await api.inspect()).refused, []);
  assert.deepEqual(network.closedPorts(), {});
});
