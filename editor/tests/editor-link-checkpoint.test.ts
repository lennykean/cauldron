import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import test from 'node:test';
import type { EditorLink } from '../../cli/tools/editor-link.ts';
import { ProjectLink } from '../../extension/container-tools/src/agents/link.ts';
import { registerEditor } from '../../extension/container-tools/src/agents/registration.ts';
import type { WorkbenchBackupBridge } from '../overlay/src/vs/code/browser/chromeExtension/editor-backup-types.ts';
import { captureWithEditorLink, EditorLinkLifecycle } from '../web/checkpoint-backups.ts';
import { prepareViewBackups } from '../web/editor-backup-barrier.ts';

// Stand-ins separate an idle acknowledgement from the actual exec exit and a later rebind.
function setup() {
  const steps: string[] = [];
  const accepted = Promise.withResolvers<boolean>();
  const ended = Promise.withResolvers<{ code: number; signal: null }>();
  const flush = Promise.withResolvers<void>();
  let clients = 0;
  function helper(pid: number) {
    const link = {
      pid,
      closeIfIdle: () => {
        steps.push(`ask ${pid}`);
        return accepted.promise;
      },
      async run() { steps.push(`run ${pid}`); },
      close() { steps.push(`close ${pid}`); },
    } as unknown as EditorLink;
    return { link, ended: ended.promise };
  }
  const owner = new ProjectLink(helper(10), async () => helper(11), async ({ pid }) => {
    steps.push(`attach ${pid}`);
  }, () => clients > 0);
  const bridge = { flushStorage: () => flush.promise } as WorkbenchBackupBridge;
  const { setCaptureLocked, bridge: capture } = captureWithEditorLink(
    bridge, (locked) => steps.push(locked ? 'lock' : 'release'),
    (id, hold) => owner.capture(id, hold), (error) => assert.fail(String(error)),
  );
  const prepare = () => prepareViewBackups({
    listDirty: () => [],
    backupCopy: async () => {},
    setCaptureLocked,
    flushStorage: capture.flushStorage,
  });
  return { steps, accepted, ended, flush, owner, prepare, release: () => setCaptureLocked(false), connect: () => clients++ };
}

test('a checkpoint waits for guest exit and a release resumes queued work on the new helper', async () => {
  const f = setup();
  f.flush.resolve();
  f.accepted.resolve(true);
  const ready = f.prepare().then(() => f.steps.push('ready'));
  await setImmediate();
  assert.deepEqual(f.steps, ['lock', 'ask 10']);
  const later = f.owner.run(['git']);
  f.ended.resolve({ code: 0, signal: null });
  await ready;
  assert.deepEqual(f.steps, ['lock', 'ask 10', 'ready']);
  f.release();
  await later;
  assert.deepEqual(f.steps.slice(-3), ['release', 'attach 11', 'run 11']);
});

test('busy commands and clients refuse capture without closing or replacing the helper', async () => {
  for (const client of [false, true]) {
    const f = setup();
    if (client) f.connect();
    f.flush.resolve();
    f.accepted.resolve(false);
    await assert.rejects(f.prepare(), /busy/);
    await f.owner.run(['git']);
    assert.deepEqual(f.steps, ['lock', ...(client ? [] : ['ask 10']), 'release', 'run 10']);
  }
});

test('a timeout during a storage flush never parks a later editor', async () => {
  const f = setup();
  const ready = f.prepare();
  await setImmediate();
  f.release();
  f.flush.resolve();
  await ready;
  assert.deepEqual(f.steps, ['lock', 'release']);
});

test('release while the guest is exiting waits and binds once', async () => {
  const f = setup();
  const parking = f.owner.capture('old', true);
  await setImmediate();
  const release = f.owner.capture('old', false);
  f.accepted.resolve(true);
  await setImmediate();
  assert.deepEqual(f.steps, ['ask 10']);
  f.ended.resolve({ code: 0, signal: null });
  await Promise.all([parking, release]);
  await f.owner.capture('old', false);
  assert.deepEqual(f.steps, ['ask 10', 'attach 11']);
});

test('a client arriving during the guest handshake aborts the checkpoint', async () => {
  const f = setup();
  f.flush.resolve();
  const ready = f.prepare();
  await setImmediate();
  f.connect();
  f.accepted.resolve(true);
  f.ended.resolve({ code: 0, signal: null });
  await assert.rejects(ready, /busy/);
  await f.owner.run(['git']);
  assert.deepEqual(f.steps, ['lock', 'ask 10', 'release', 'attach 11', 'run 11']);
});

test('a delayed release cannot resume a newer capture or a disposed view', async () => {
  const f = setup();
  f.accepted.resolve(true);
  f.ended.resolve({ code: 0, signal: null });
  await f.owner.capture('one', true);
  await f.owner.capture('two', true);
  await f.owner.capture('one', false);
  assert.ok(f.owner.parked);
  f.owner.dispose();
  await f.owner.capture('two', false);
  assert.deepEqual(f.steps, ['ask 10']);
});

test('release waits for a manual decision, skips a stopped host or closing page, and retries on a live engine', async () => {
  for (const phase of ['suspended', 'running', 'unavailable', 'closing']) {
    const lifecycle = new EditorLinkLifecycle();
    lifecycle.update('running');
    const seen: boolean[] = [];
    const change = async (_id: string, hold: boolean) => { seen.push(hold); };
    let closed = false;
    await lifecycle.change(change, () => closed, 'periodic', false);
    lifecycle.update('suspending');
    await lifecycle.change(change, () => closed, 'manual', true);
    const release = lifecycle.change(change, () => closed, 'manual', false);
    await setImmediate();
    assert.deepEqual(seen, [false, true]);
    closed = phase === 'closing';
    lifecycle.update(closed ? 'running' : phase);
    await release;
    assert.deepEqual(seen, phase === 'running' ? [false, true, false] : [false, true]);
  }
});

test('a failed rebind is visible and a later release retries the existing socket', async () => {
  const current = {
    link: { closeIfIdle: async () => true } as unknown as EditorLink,
    ended: Promise.resolve({ code: 0, signal: null }),
  };
  let attempts = 0;
  const owner = new ProjectLink(current, async () => {
    if (!attempts++) throw new Error('Busy socket');
    return current;
  }, () => {}, () => false);
  await owner.capture('first', true);
  await assert.rejects(owner.capture('first', false), /Busy socket/);
  assert.ok(owner.parked);
  await owner.capture('again', true);
  await owner.capture('again', false);
  assert.equal(attempts, 2);
  assert.equal(owner.parked, false);
});

test('the one-use registration closes guest input, rejects unrelated peers and ends with its host', async () => {
  for (const own of [true, false]) {
    const stop = new AbortController();
    const guest = new TransformStream<Uint8Array, Uint8Array>({
      transform(value, stream) {
        stream.enqueue(own ? value.subarray(0, 1) : new Uint8Array([0]));
        stream.enqueue(value.subarray(1));
      },
      flush() { inputEnded = true; },
    }, undefined, { highWaterMark: 4 });
    let inputEnded = false;
    let portClosed = false;
    let peerClosed = false;
    const registration = registerEditor({
      async listen() {
        return {
          port: 4356,
          connections: new ReadableStream({
            start(stream) {
              stream.enqueue({ readable: guest.readable, writable: new WritableStream({ close() { peerClosed = true; } }) });
            },
            cancel() { portClosed = true; },
          }),
        };
      },
    }, {
      container: 'alpine',
      spawn(command, args) {
        assert.deepEqual([command, ...args!], ['/opt/cauldron/bin/busybox', 'nc', '127.0.0.1', '4356']);
        return {
          pid: Promise.resolve(53), stdin: guest.writable, stdout: new ReadableStream(), stderr: new ReadableStream(),
          ended: new Promise(() => {}), kill() { assert.fail('a registration must need no signals'); },
        };
      },
    }, stop.signal);
    if (own) assert.equal(await registration, 53);
    else await assert.rejects(registration, /Unknown editor registration/);
    assert.ok(inputEnded && portClosed);
    assert.equal(peerClosed, !own);
    stop.abort();
    await setImmediate();
    assert.ok(peerClosed);
  }
});

test('terminal waits for replacement only during Suspend of its current engine', () => {
  const lifecycle = new EditorLinkLifecycle();
  const transition = () => lifecycle.suspension;
  lifecycle.update('running');
  assert.equal(transition(), undefined);
  for (const outcome of ['running', 'problem', 'unavailable', 'stopped']) {
    lifecycle.update('suspending');
    const cancelled = transition();
    assert.ok(cancelled && !cancelled.aborted);
    lifecycle.update(outcome);
    assert.ok(cancelled.aborted);
    assert.equal(transition(), undefined);
    lifecycle.update('running');
  }
  // The add-on announces running and replaces the engine on different channels, in either order.
  for (const stateFirst of [false, true]) {
    lifecycle.update('suspending');
    const pending = transition();
    assert.ok(pending);
    lifecycle.update('suspended');
    lifecycle.update('resuming');
    if (stateFirst) lifecycle.update('running');
    assert.equal(transition(), pending);
    assert.ok(!pending.aborted);
    lifecycle.endSuspension();
    assert.equal(transition(), undefined);
    if (!stateFirst) lifecycle.update('running');
    assert.equal(transition(), undefined);
  }
});
