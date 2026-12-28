import type { NetworkState, OpenPort } from '@cauldron/api-client';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import { startKit, until, type Kit } from './test-kit.ts';

const FAST = { speed: 20, images: ['nginx:alpine', 'alpine'] };
const TOKEN = 'a-token-with-enough-characters';

const run = async ({ docker }: Kit, name: string, Image: string, options: object = {}) => {
  const { Id } = await docker.containers.create({ name, Image, ...options });
  await docker.containers.start(Id);
  return Id;
};
const web = { HostConfig: { PortBindings: { '80/tcp': [{ HostPort: '8080' }] } } };
const fetching = (address: string) => ({ Cmd: ['wget', '-T', '2', '-q', '-O', '-', address] });

/** Waits until the engine says something about the network that is right. */
const seen = (kit: Kit, isRight: (state: NetworkState) => boolean) =>
  until(async () => {
    const state = await kit.cauldron.network.inspect();
    return isRight(state) && state;
  });

test('the page finds the bridge as soon as somebody starts it, and loses it when it ends', async (t) => {
  const kit = await startKit(t, FAST);
  const { cauldron, machine } = kit;
  const { pc } = machine.kernel.outside;
  assert.deepEqual(await cauldron.network.inspect(), { origin: null, own: false, bridge: null, ports: [], refused: [] });
  await run(kit, 'web', 'nginx:alpine', web);
  await assert.rejects(pc.visit(8080), /ECONNREFUSED/);

  await cauldron.network.useBridge({ token: TOKEN });
  await seen(kit, ({ bridge }) => bridge?.problem === 'unreachable');
  pc.startBridge({ token: TOKEN });
  await seen(kit, ({ bridge }) => bridge?.status === 'on');
  assert.match(await pc.visit(8080), /^HTTP\/1.1 200 OK/);

  pc.stopBridge();
  assert.equal((await seen(kit, ({ bridge }) => bridge?.status !== 'on')).bridge!.status, 'connecting');
  await assert.rejects(pc.visit(8080), /ECONNREFUSED/);
  await cauldron.network.useBridge(null);
  assert.equal((await cauldron.network.inspect()).bridge, null);
});

test('a bridge with another token does not let the page in, and the page waits for a better one', async (t) => {
  const kit = await startKit(t, FAST);
  kit.machine.kernel.outside.pc.startBridge({ token: 'another-token-of-somebody' });
  await kit.cauldron.network.useBridge({ token: TOKEN });
  assert.match((await seen(kit, ({ bridge }) => bridge?.problem === 'wrongToken')).bridge!.message, /does not accept this token/);
  await kit.cauldron.network.useBridge({ token: 'another-token-of-somebody' });
  await seen(kit, ({ bridge }) => bridge?.status === 'on');
});

test('containers reach what the bridge allows, and the engine says what they did not reach', async (t) => {
  const kit = await startKit(t, FAST);
  const { pc } = kit.machine.kernel.outside;
  const logs = async (name: string) => {
    await until(async () => (await kit.docker.containers.inspect(name)).State.Status === 'exited');
    let text = '';
    for await (const { data } of await kit.docker.containers.logs(name, { stdout: true, stderr: true })) text += new TextDecoder().decode(data);
    return text;
  };
  await run(kit, 'early', 'alpine', fetching('http://shop.example.com:8000/'));
  assert.equal((await seen(kit, ({ refused }) => refused.length === 1)).refused[0]!.reason, 'bridgeOff');

  pc.startBridge({ allow: ['192.168.1.20'] });
  await kit.cauldron.network.useBridge({ token: TOKEN });
  await seen(kit, ({ bridge }) => bridge?.status === 'on');
  await run(kit, 'later', 'alpine', fetching('http://shop.example.com:8000/'));
  assert.match(await logs('later'), /The stand-in plays shop\.example\.com/);
  await run(kit, 'allowed', 'alpine', fetching('http://192.168.1.20:9000/'));
  assert.match(await logs('allowed'), /The stand-in plays 192\.168\.1\.20/);
  await run(kit, 'nas', 'alpine', fetching('http://192.168.1.10:9000/'));
  // What was refused before the bridge was on is forgotten.
  const { refused } = await seen(kit, ({ refused }) => refused.length === 1);
  assert.deepEqual([refused[0]!.reason, refused[0]!.blocked!.option], ['blocked', '--allow 192.168.1.10']);
});

test('a container runs although another program has its port, and gets it later', async (t) => {
  const kit = await startKit(t, FAST);
  const { pc } = kit.machine.kernel.outside;
  const id = await run(kit, 'web', 'nginx:alpine', web);
  const onThisPc = (wanted: OpenPort['onThisPc']) => seen(kit, ({ ports }) => ports[0]?.onThisPc === wanted);
  assert.deepEqual((await onThisPc('off')).ports, [{ container: id, port: 80, hostPort: 8080, openedBy: 'settings', onThisPc: 'off' }]);
  pc.taken.add(8080);
  pc.startBridge();
  await kit.cauldron.network.useBridge({ token: TOKEN });
  const { refused } = await onThisPc('inUse');
  assert.deepEqual(refused.map(({ reason, port, container }) => [reason, port, container]), [['portInUse', 8080, id]]);
  await kit.docker.containers.restart(id);
  await onThisPc('inUse');
  pc.taken.clear();
  await kit.cauldron.network.useBridge({ token: TOKEN });
  assert.deepEqual((await onThisPc('open')).refused, []);
  // nginx needs a moment until it listens.
  await until(async () => (await pc.visit(8080).catch(() => '')).startsWith('HTTP/1.1 200 OK'));
});

test('ports that nobody has published open on request, or because somebody works in the container', async (t) => {
  const kit = await startKit(t, FAST);
  const { network } = kit.cauldron;
  const { pc } = kit.machine.kernel.outside;
  pc.startBridge();
  await network.useBridge({ token: TOKEN });
  const shop = await run(kit, 'shop', 'nginx:alpine', { HostConfig: { OpenPorts: true } });
  const other = await run(kit, 'other', 'nginx:alpine');
  const open = (wanted: string[]) => seen(kit, ({ ports }) => isDeepStrictEqual(ports.map(({ container, port, hostPort, openedBy }) => `${container === shop ? 'shop' : 'other'} ${port} ${hostPort} ${openedBy}`), wanted));
  await open(['shop 80 80 program']);
  assert.equal(await network.openPort(other, 80), 81);
  await open(['shop 80 80 program', 'other 80 81 request']);
  await until(async () => (await pc.visit(81).catch(() => '')).startsWith('HTTP/1.1 200 OK'));
  await network.closePort(other, 80);
  await kit.docker.containers.stop(shop);
  await open([]);
  await assert.rejects(pc.visit(81), /ECONNREFUSED/);
});
