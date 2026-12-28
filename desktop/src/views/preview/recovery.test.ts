import type { ContainerSummary, MachineProcess } from '@cauldron/api-client';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fixedPort, isListening, recoveryActions, recoveryTarget, stoppedCandidates } from './recovery.ts';

const dev = { Id: 'dev-id', State: 'running', Labels: { 'cauldron.environment': 'shop' } } as unknown as ContainerSummary;
const web = { Id: 'web-id', State: 'running', HostConfig: { NetworkMode: 'bridge' }, Labels: { 'cauldron.project': 'shop' } } as unknown as ContainerSummary;

const tcp = { protocol: 'tcp', address: '127.0.0.1', port: 3000 } as const;
const process = (container: string, ...listening: MachineProcess['listening']) => ({ container, listening });

test('a sidecar can serve 8000:3000 from the dev network while unrelated listeners cannot', () => {
  const source = { container: dev, port: 8000, inside: 3000, protocol: 'tcp' } as const;
  const binding = { container: dev.Id, hostPort: 8000, port: 3000, openedBy: 'settings', onThisPc: 'off' } as const;
  const inside = fixedPort([binding], source, dev.Id)!.port;
  const sidecar = { ...web, HostConfig: { NetworkMode: `container:${dev.Id}` } };
  const processes = [process(dev.Id), process(web.Id, tcp)];
  assert.equal(isListening(processes, dev.Id, inside, [dev, sidecar]), true);
  assert.equal(isListening(processes, dev.Id, inside, [dev, web]), false);
  assert.equal(isListening(processes, dev.Id, inside, [dev]), undefined);
  const proxy = { ...sidecar, Id: 'proxy' };
  const chained = { ...web, HostConfig: { NetworkMode: 'container:proxy' } };
  assert.equal(isListening(processes, dev.Id, inside, [dev, proxy, chained]), true);
  assert.equal(isListening(processes, dev.Id, inside, [dev, chained]), undefined);
});

test('only a matching fixed TCP mapping in the target environment needs listener updates', () => {
  const source = { container: dev, port: 8000, inside: 3000, protocol: 'tcp' } as const;
  const binding = { container: dev.Id, hostPort: 8000, port: 3000, openedBy: 'settings', onThisPc: 'off' } as const;
  assert.equal(fixedPort([binding], source, dev.Id), binding);
  assert.equal(fixedPort(undefined, source, dev.Id), undefined);
  assert.equal(fixedPort([binding], undefined, dev.Id), undefined);
  assert.equal(fixedPort([binding], { ...source, protocol: 'udp' }, dev.Id), undefined);
  assert.equal(fixedPort([binding], source, web.Id), undefined);
  for (const change of [{ container: web.Id }, { hostPort: 8080 }, { port: 8080 }, { openedBy: 'program' }, { openedBy: 'request' }] as const) {
    assert.equal(fixedPort([{ ...binding, ...change }], source, dev.Id), undefined);
  }
});

test('a published port can lose and regain its TCP listener without a container restart', () => {
  const other = process(web.Id, tcp);
  const shell = process(dev.Id, { ...tcp, protocol: 'udp' }, { ...tcp, port: 8000 });
  const server = process(dev.Id, tcp);
  const snapshots = [[shell, server], [shell, other], [shell, server, other]];
  assert.deepEqual(snapshots.map((processes) => isListening(processes, dev.Id, 3000, [dev, web])), [true, false, true]);
  assert.equal(isListening([process(dev.Id)], dev.Id, 3000, [dev]), false);
});

test('missing machine or process data cannot confirm the absence of a server', () => {
  assert.equal(isListening(undefined, dev.Id, 3000, [dev]), undefined);
  assert.equal(isListening([], dev.Id, 3000, [dev]), undefined);
  assert.equal(isListening([process(web.Id, tcp)], dev.Id, 3000, [dev, web]), undefined);
  assert.equal(isListening([process(dev.Id), { container: dev.Id }], dev.Id, 3000, [dev]), undefined);
});

test('a missing server belongs to the open environment only if the preview agrees', () => {
  const containers = [web, dev];
  assert.equal(recoveryTarget(containers, 'shop', undefined, dev.Id), dev.Id);
  assert.equal(recoveryTarget(containers, 'shop', 'shop', undefined), dev.Id);
  assert.equal(recoveryTarget(containers, undefined, 'shop', dev.Id), undefined);
  assert.equal(recoveryTarget(containers, 'shop', 'other', dev.Id), undefined);
  assert.equal(recoveryTarget(containers, 'shop', undefined, web.Id), undefined);
  assert.equal(recoveryTarget(containers, 'shop', 'shop', 'removed-id'), undefined);
  assert.equal(recoveryTarget([web], 'shop', undefined, undefined), undefined);
  assert.equal(recoveryTarget([dev, { ...dev, Id: 'duplicate' }], 'shop', undefined, undefined), undefined);
  assert.equal(recoveryTarget([{ ...dev, Doing: 'stopping' }], 'shop', 'shop', dev.Id), undefined);
  for (const State of ['exited', 'paused', 'restarting'] as const) {
    assert.equal(recoveryTarget([{ ...dev, State }], 'shop', 'shop', dev.Id), undefined);
  }
});

test('only the last publisher can offer Start or delay recovery while its bindings load', () => {
  const stopped = { ...web, State: 'exited' as const };
  const other = { ...dev, State: 'exited' as const };
  assert.deepEqual(stoppedCandidates([dev, stopped], dev.Id), []);
  assert.deepEqual(stoppedCandidates([other, stopped], web.Id), [stopped]);
  assert.deepEqual(stoppedCandidates([dev, stopped], undefined), [stopped]);
});

test('only confirmed actions target the environment, with no guessed command', () => {
  assert.deepEqual(recoveryActions(dev.Id, undefined), []);
  const actions = [
    { label: 'Run Task…', action: { action: 'task', container: dev.Id } },
    { label: 'Open Terminal', action: { action: 'terminal', container: dev.Id } },
  ];
  assert.deepEqual(recoveryActions(dev.Id, {}), actions);
  assert.deepEqual(recoveryActions(dev.Id, { startup: 'serve' }), [
    { label: 'Run Startup Task', action: { action: 'task', container: dev.Id, startup: 'serve' } },
    ...actions,
  ]);
});
