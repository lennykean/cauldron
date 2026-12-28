import type { ContainerSummary } from '@cauldron/api-client';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Outside } from './bridge.ts';
import { byListening, openPorts, publishedPorts, shownPorts } from './ports.ts';

const container = (Id: string, ...ports: number[]) => ({ Id, State: 'running', Ports: ports.map((port) => ({ PublicPort: port, PrivatePort: port, Type: 'tcp', IP: '127.0.0.1' })) }) as unknown as ContainerSummary;
const lines = (ports: ReturnType<typeof byListening>) => ports.map(({ port, isQuiet }) => `${port}${isQuiet ? ' quiet' : ''}`);

test('the ports where a program listens come first', () => {
  const ports = publishedPorts([container('queue', 4369, 5671, 15671, 15672)]);
  assert.deepEqual(lines(byListening(ports, new Set(['queue/4369', 'queue/15672', 'queue/9999']))), ['4369', '15672', '5671 quiet', '15671 quiet']);
});

test('as long as nothing listens, nobody knows which ones will be used', () => {
  const ports = publishedPorts([container('slow', 80, 443), container('web', 3000, 9229)]);
  assert.deepEqual(lines(byListening(ports, new Set())), ['80', '443', '3000', '9229']);
  assert.deepEqual(lines(byListening(ports, new Set(['web/3000']))), ['80', '443', '3000', '9229 quiet']);
});

test('a preview also finds what a program listens on in a dev container, and nothing twice', () => {
  const open = (id: string, port: number, hostPort: number, openedBy: string) => ({ container: id, port, hostPort, openedBy, onThisPc: 'off' });
  const outside = { ports: [open('dev', 5173, 5173, 'program'), open('web', 80, 80, 'settings'), open('gone', 9000, 9000, 'program')] } as unknown as Outside;
  const found = openPorts([container('web', 80), container('dev')], outside);
  assert.deepEqual(found.map(({ container, port }) => `${container.Id} ${port}`), ['web 80', 'dev 5173']);
  assert.deepEqual(openPorts([container('web', 80)], null).map(({ port }) => port), [80]);
  const early = { ...container('dev'), State: 'created' as const };
  assert.deepEqual(openPorts([early], outside), [], 'the list does not say yet that it runs');
});

test('shownPorts includes published UDP ports and dev-server ports while skipping ephemeral and debugger program ports', () => {
  const open = (id: string, port: number, hostPort: number, openedBy: string) => ({ container: id, port, hostPort, openedBy, onThisPc: 'off' });
  const udp = { Id: 'dns', State: 'running', Ports: [{ PublicPort: 53, PrivatePort: 53, Type: 'udp', IP: '127.0.0.1' }] } as unknown as ContainerSummary;
  const outside = {
    ports: [
      open('dev', 5173, 5173, 'program'),
      open('dev', 9229, 9229, 'program'),
      open('dev', 41234, 41234, 'program'),
      open('web', 80, 80, 'settings'),
      open('web', 35000, 35000, 'request'),
    ],
  } as unknown as Outside;
  const found = shownPorts([udp, container('web', 80), container('dev')], outside);
  assert.deepEqual(
    found.map(({ container, port, protocol }) => `${container.Id} ${port}/${protocol}`),
    ['dns 53/udp', 'web 80/tcp', 'dev 5173/tcp', 'web 35000/tcp'],
  );
});
