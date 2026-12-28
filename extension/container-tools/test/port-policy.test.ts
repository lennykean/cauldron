import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isHttpResponse, isSkippedPort, markPortClaimed, portForwardAction, PORT_NOTICE_GRACE_MS, syncClaimedPorts, updateClaimedPorts } from '../src/port-policy.ts';

test('isSkippedPort skips ephemeral program ports, debuggers, databases, and ignored ports', () => {
  assert.equal(isSkippedPort({ port: 5173, hostPort: 5173, openedBy: 'program' }), false);
  assert.equal(isSkippedPort({ port: 3000, hostPort: 3000, openedBy: 'program' }), false);
  assert.equal(isSkippedPort({ port: 8080, hostPort: 8080, openedBy: 'settings' }), false);
  assert.equal(isSkippedPort({ port: 41234, hostPort: 41234, openedBy: 'program' }), true);
  assert.equal(isSkippedPort({ port: 9229, hostPort: 9229, openedBy: 'program' }), true);
  assert.equal(isSkippedPort({ port: 9222, hostPort: 9222, openedBy: 'program' }), true);
  assert.equal(isSkippedPort({ port: 5678, hostPort: 5678, openedBy: 'program' }), true);
  assert.equal(isSkippedPort({ port: 5432, hostPort: 5432, openedBy: 'settings' }), true);
  assert.equal(isSkippedPort({ port: 6379, hostPort: 6379, openedBy: 'program' }), true);
  assert.equal(isSkippedPort({ port: 5173, hostPort: 5173, openedBy: 'program' }, new Set([5173])), true);
});

test('portForwardAction obeys remote.autoForwardPorts, remote.portsAttributes, and devcontainer portsAttributes', () => {
  assert.equal(portForwardAction({ port: 5173, autoForwardPorts: false }), 'ignore');
  assert.equal(portForwardAction({ port: 5173, autoForwardPorts: true }), 'notify');
  assert.equal(
    portForwardAction({ port: 5173, autoForwardPorts: true, portsAttributes: { '5173': { onAutoForward: 'silent' } } }),
    'silent',
  );
  assert.equal(
    portForwardAction({ port: 5173, autoForwardPorts: true, portsAttributes: { '5000-5999': { onAutoForward: 'openPreview' } } }),
    'openPreview',
  );
  assert.equal(
    portForwardAction({
      port: 5173,
      autoForwardPorts: true,
      portsAttributes: { '5000-5999': { onAutoForward: 'silent' }, '5173': { onAutoForward: 'openPreview' } },
    }),
    'openPreview',
  );
  assert.equal(
    portForwardAction({
      port: 3000,
      autoForwardPorts: true,
      devcontainerPorts: [{ port: 3000, onAutoForward: 'ignore' }],
    }),
    'ignore',
  );
  assert.equal(
    portForwardAction({
      port: 3000,
      autoForwardPorts: true,
      otherPortsAttributes: { onAutoForward: 'silent' },
    }),
    'silent',
  );
  assert.equal(
    portForwardAction({
      port: 3000,
      autoForwardPorts: true,
      devcontainerPorts: [{ port: 3000, onAutoForward: 'openPreview' }],
      otherPortsAttributes: { onAutoForward: 'silent' },
    }),
    'openPreview',
  );
  assert.equal(
    portForwardAction({
      port: 3000,
      autoForwardPorts: true,
      devcontainerOtherPorts: { onAutoForward: 'silent' },
    }),
    'silent',
  );
  assert.equal(
    portForwardAction({
      port: 3000,
      autoForwardPorts: true,
      otherPortsAttributes: { onAutoForward: 'openPreview' },
      devcontainerOtherPorts: { onAutoForward: 'silent' },
    }),
    'openPreview',
  );
  assert.equal(
    portForwardAction({
      port: 3000,
      autoForwardPorts: true,
      devcontainerPorts: [{ port: 3000, onAutoForward: 'ignore' }],
      devcontainerOtherPorts: { onAutoForward: 'notify' },
    }),
    'ignore',
  );
  // Wide range in devcontainer.json (`"3000-9999": { "onAutoForward": "ignore" }`) with an exact-port override.
  assert.equal(
    portForwardAction({
      port: 4500,
      autoForwardPorts: true,
      devcontainerPorts: [
        { port: 3000, endPort: 9999, onAutoForward: 'ignore' },
        { port: 5180, onAutoForward: 'notify' },
      ],
    }),
    'ignore',
  );
  assert.equal(
    portForwardAction({
      port: 5180,
      autoForwardPorts: true,
      devcontainerPorts: [
        { port: 3000, endPort: 9999, onAutoForward: 'ignore' },
        { port: 5180, onAutoForward: 'notify' },
      ],
    }),
    'notify',
  );
  // Explicit mapping controls: openBrowser/openBrowserOnce normalize to notify, localhost:PORT matches,
  // and regex/command-line patterns are ignored rather than matching ports.
  assert.equal(
    portForwardAction({ port: 5173, autoForwardPorts: true, portsAttributes: { '5173': { onAutoForward: 'openBrowser' } } }),
    'notify',
  );
  assert.equal(
    portForwardAction({ port: 5173, autoForwardPorts: true, devcontainerPorts: [{ port: 5173, onAutoForward: 'openBrowserOnce' }] }),
    'notify',
  );
  assert.equal(
    portForwardAction({ port: 5173, autoForwardPorts: true, otherPortsAttributes: { onAutoForward: 'openBrowser' } }),
    'notify',
  );
  assert.equal(
    portForwardAction({ port: 5173, autoForwardPorts: true, portsAttributes: { 'localhost:5173': { onAutoForward: 'silent' } } }),
    'silent',
  );
  assert.equal(
    portForwardAction({
      port: 5173,
      autoForwardPorts: true,
      portsAttributes: { '.*vite.*': { onAutoForward: 'ignore' }, '/node/': { onAutoForward: 'silent' } },
      otherPortsAttributes: { onAutoForward: 'openPreview' },
    }),
    'openPreview',
  );
});

test('updateClaimedPorts holds closed ports for the grace window so watcher restarts do not repeat notices', () => {
  const t0 = 1_000_000;
  // First open claims the port.
  const s1 = updateClaimedPorts({}, ['c1/5300'], t0);
  assert.deepEqual(s1.newlyOpened, ['c1/5300']);
  assert.deepEqual(s1.next, { 'c1/5300': null });

  // Port closes briefly (e.g. node --watch save): recorded with closedAt timestamp.
  const s2 = updateClaimedPorts(s1.next, [], t0 + 5_000);
  assert.deepEqual(s2.newlyOpened, []);
  assert.deepEqual(s2.next, { 'c1/5300': t0 + 5_000 });

  // Reload while closed still inside grace window keeps the original closedAt timestamp.
  const s3 = updateClaimedPorts(s2.next, [], t0 + 10_000);
  assert.deepEqual(s3.newlyOpened, []);
  assert.deepEqual(s3.next, { 'c1/5300': t0 + 5_000 });

  // Server reopens inside the 30 s grace window: NO new notice, closedAt cleared.
  const s4 = updateClaimedPorts(s3.next, ['c1/5300'], t0 + 11_000);
  assert.deepEqual(s4.newlyOpened, []);
  assert.deepEqual(s4.next, { 'c1/5300': null });

  // Server closes and stays closed past PORT_NOTICE_GRACE_MS: reopening triggers a new notice.
  const s5 = updateClaimedPorts(s4.next, [], t0 + 20_000);
  const s6 = updateClaimedPorts(s5.next, ['c1/5300'], t0 + 20_000 + PORT_NOTICE_GRACE_MS);
  assert.deepEqual(s6.newlyOpened, ['c1/5300']);
  assert.deepEqual(s6.next, { 'c1/5300': null });
});

test('syncClaimedPorts leaves in-flight ports unsettled until markPortClaimed is called', () => {
  const t0 = 1_000_000;
  // Unsettled port stays pending across reloads until markPortClaimed records delivery.
  const first = syncClaimedPorts({}, ['c1/5173'], t0);
  assert.deepEqual(first.pending, ['c1/5173']);
  assert.deepEqual(first.next, {});

  const afterInterruptedReload = syncClaimedPorts(first.next, ['c1/5173'], t0 + 1_000);
  assert.deepEqual(afterInterruptedReload.pending, ['c1/5173']);

  // Once settled with a dispatch token, subsequent syncs preserve that token while open and enter grace on close.
  const settled = markPortClaimed(afterInterruptedReload.next, 'c1/5173', 'tok-1');
  const afterDeliveredReload = syncClaimedPorts(settled, ['c1/5173'], t0 + 2_000);
  assert.deepEqual(afterDeliveredReload.pending, []);
  assert.deepEqual(afterDeliveredReload.next, { 'c1/5173': 'tok-1' });

  const closed = syncClaimedPorts(afterDeliveredReload.next, [], t0 + 5_000);
  assert.deepEqual(closed.next, { 'c1/5173': t0 + 5_000 });
  const reopenedSoon = syncClaimedPorts(closed.next, ['c1/5173'], t0 + 10_000);
  assert.deepEqual(reopenedSoon.pending, []);
  const reopenedLate = syncClaimedPorts(closed.next, ['c1/5173'], t0 + 5_000 + PORT_NOTICE_GRACE_MS);
  assert.deepEqual(reopenedLate.pending, ['c1/5173']);
});

test('isHttpResponse recognizes HTTP status lines and rejects non-HTTP protocols', () => {
  const bytes = (s: string) => new TextEncoder().encode(s);
  assert.equal(isHttpResponse(bytes('HTTP/1.1 200 OK\r\n')), true);
  assert.equal(isHttpResponse(bytes('HTTP/1.0 405 Method Not Allowed\r\n')), true);
  assert.equal(isHttpResponse(bytes('Content-Length: 42\r\n\r\n')), false);
  assert.equal(isHttpResponse(bytes('SSH-2.0-OpenSSH\r\n')), false);
  assert.equal(isHttpResponse(new Uint8Array([0x00, 0x01, 0x02])), false);
});
