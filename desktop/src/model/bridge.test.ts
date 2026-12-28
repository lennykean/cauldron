import type { Bridge, ContainerSummary, NetworkState, OpenPort, Refusal } from '@cauldron/api-client';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { canPreview, isOnPc, isTaken, optionFor, pendingForwards, placeOf, previewBridgeAction, reasonFor, refusals, stageOf, withOption } from './bridge.ts';
import { portWords, publishedPorts } from './ports.ts';

const ON: Bridge = { status: 'on', problem: null, message: '', own: false, url: null };
const outside = (bridge: Bridge | null, refused: Refusal[] = [], ports: OpenPort[] = []): NetworkState => ({ origin: null, own: false, bridge, ports, refused });
const web = (onThisPc: OpenPort['onThisPc'], container = 'web'): OpenPort => ({ container, hostPort: 8080, port: 80, openedBy: 'settings', onThisPc });
const refusal = (change: Partial<Refusal> = {}): Refusal => ({ time: 1, container: 'app', host: 'db.example.com', port: 5432, reason: 'bridgeOff', blocked: null, message: 'This app tried to reach it.', advice: 'Turn it on.', ...change });
const container = (Id: string, Ports: ContainerSummary['Ports']) => ({ Id, Ports }) as ContainerSummary;

test('whoever looks at the bridge learns whether to wait or to do something', () => {
  const stage = (status: Bridge['status'], problem: Bridge['problem']) => stageOf({ ...ON, status, problem });
  assert.equal(stageOf(null), 'off');
  assert.equal(stage('connecting', null), 'waiting');
  assert.equal(stage('off', 'unreachable'), 'waiting');
  assert.equal(stage('off', 'wrongToken'), 'stuck');
  assert.equal(stage('on', null), 'on');
});

test('ports are there once, and in order', () => {
  const web: ContainerSummary['Ports'] = [
    { IP: '0.0.0.0', PrivatePort: 80, PublicPort: 8080, Type: 'tcp' },
    { IP: '::', PrivatePort: 80, PublicPort: 8080, Type: 'tcp' },
    { PrivatePort: 443, Type: 'tcp' },
  ];
  const dns: ContainerSummary['Ports'] = [{ IP: '0.0.0.0', PrivatePort: 53, PublicPort: 5353, Type: 'udp' }];
  assert.deepEqual(publishedPorts([container('web', web), container('dns', dns), container('none', null)]).map(portWords), ['5353:53/udp', '8080:80']);
});

test('localhost only leads to a container while the bridge is on, and has the port', () => {
  assert.equal(isOnPc(undefined, 'web', 8080), false);
  assert.equal(isOnPc(outside(null), 'web', 8080), false);
  const busy = refusal({ container: 'web', port: 8080, reason: 'portInUse' });
  assert.equal(isOnPc(outside(ON, [], [web('open')]), 'web', 8080), true);
  assert.equal(isOnPc(outside(ON, [busy], [web('inUse')]), 'web', 8080), false);
  assert.equal(isOnPc(outside(ON, [busy], [web('open')]), 'web', 8080), false);
  assert.equal(isOnPc(outside(ON, [busy], [web('open', 'other')]), 'other', 8080), true);
});

test('the bridge needs a live listener for this container and host port', () => {
  assert.equal(isOnPc(outside(ON), 'web', 8080), false);
  for (const port of [web('off'), web('inUse'), web('open', 'other')]) {
    assert.equal(isOnPc(outside(ON, [], [port]), 'web', 8080), false);
  }
  const active = outside(ON, [], [web('open')]);
  assert.equal(isOnPc(active, 'web', 80), false);
  assert.equal(isOnPc({ ...active, bridge: null }, 'web', 8080), false);
});

test('a UDP conflict leaves TCP Preview available on the same number', () => {
  const busy = refusal({ container: 'web', port: 8080, protocol: 'udp', reason: 'portInUse' });
  const connected = outside(ON, [busy], [web('open')]);
  assert.equal(isTaken(connected, 'web', 8080, 'udp'), true);
  assert.equal(isTaken(connected, 'web', 8080, 'tcp'), false);
  assert.equal(canPreview(undefined, connected, 'web', 8080), true);
});

test('a static site waits for the bridge before opening localhost', () => {
  const preview = (network: NetworkState | undefined) => canPreview(undefined, network, 'web', 8080);
  assert.equal(preview(undefined), false);
  assert.equal(preview(outside(null)), false);
  assert.equal(preview(outside({ ...ON, status: 'connecting' })), false);
  assert.equal(preview(outside(ON, [], [web('inUse')])), false);
  assert.equal(preview(outside(ON, [], [web('open')])), true);
  assert.equal(preview(outside(null, [], [web('off')])), false);
});

test('a preview origin, a Docker proxy and the add-on keep their own routes', () => {
  assert.equal(canPreview('http://cauldron.localhost', undefined, 'web', 8080), true);
  assert.equal(canPreview('http://cauldron.localhost', outside(null), 'web', 8080), true);
  assert.equal(canPreview(undefined, null, 'web', 8080), true);
  assert.equal(canPreview(null, null, 'web', 8080), false);
  assert.equal(canPreview(null, outside(null), 'web', 8080), false);
  assert.equal(canPreview(null, outside(ON, [], [web('open')]), 'web', 8080), true);
});

test('Open Bridge only navigates, even if the bridge disconnects before the click', () => {
  const state = outside(ON, [], [web('inUse')]);
  const action = previewBridgeAction(state);
  state.bridge = null;
  assert.deepEqual(action, { action: 'open', view: 'bridge', params: {} });
  assert.deepEqual(previewBridgeAction(state), { action: 'bridge', on: true });
});

test('each thing that a container could not reach is there once, the newest first', () => {
  const list = [refusal(), refusal({ host: 'api.example.com', port: 443, time: 2 }), refusal({ time: 3 }), refusal({ reason: 'portInUse', time: 4 })];
  assert.deepEqual(refusals(outside(null, list)).map(({ host, time }) => [host, time]), [['db.example.com', 3], ['api.example.com', 2]]);
  // With the bridge, only what it does not allow is still in the way.
  const blocked = refusal({ host: '192.168.1.10', reason: 'blocked', time: 5 });
  assert.deepEqual(refusals(outside(ON, [...list, blocked])), [blocked]);
  assert.deepEqual(refusals(null), []);
});

test('a refusal in a few words, with the option that helps', () => {
  assert.equal(placeOf(refusal()), 'db.example.com:5432');
  assert.equal(placeOf(refusal({ port: 443 })), 'db.example.com');
  assert.equal(placeOf(refusal({ host: '::1' })), '[::1]:5432');
  const local = refusal({ blocked: { address: '192.168.1.10', what: 'a private address', option: '--allow 192.168.1.10' } });
  assert.equal(reasonFor(local), 'A private address');
  assert.equal(optionFor(local), '--allow 192.168.1.10');
  const never = refusal({ blocked: { address: '240.0.0.1', what: 'not a usable address', option: null } });
  assert.equal(reasonFor(never), 'Not a usable address');
  assert.equal(reasonFor(refusal()), '');
  assert.equal(optionFor(never), undefined);
  assert.equal(withOption('cauldron-bridge --allow 10.0.0.1', '--allow 10.0.0.1'), 'cauldron-bridge --allow 10.0.0.1');
  assert.equal(withOption('cauldron-bridge --allow 10.0.0.11', '--allow 10.0.0.1'), 'cauldron-bridge --allow 10.0.0.11 --allow 10.0.0.1');
});

test('a saved forward remains removable while idle, without claiming a previous host port', () => {
  const request = { container: 'db', port: 5432 };
  const active = { ...request, hostPort: 5433, openedBy: 'request' as const, onThisPc: 'open' as const };
  const state = { ...outside(ON), requested: [request] };
  assert.deepEqual(pendingForwards(state), [request]);
  assert.deepEqual(pendingForwards({ ...state, ports: [active] }), []);
  assert.deepEqual(pendingForwards({ ...state, ports: [{ ...active, container: 'other' }] }), [request]);
  assert.deepEqual(pendingForwards({ ...state, ports: [{ ...active, openedBy: 'settings' }] }), [request]);
  assert.deepEqual(pendingForwards(outside(null)), []);
});
