import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import test from 'node:test';
import type { WorkbenchBackupBridge } from '../overlay/src/vs/code/browser/chromeExtension/editor-backup-types.ts';
import { captureWithEditorLink } from '../web/checkpoint-backups.ts';
import { formatFailureReason } from '../web/suspend-policy.ts';
import {
  registerEditorBackupView, withConfirmedEditorBackups,
  type ActiveViewRegistry, type BackupChannel, type BackupChannelMessage,
} from '../web/editor-backup-barrier.ts';

// Drive release and owner loss separately. A real owner can disappear without posting a release.
function viewChannel() {
  const listeners = new Set<(message: BackupChannelMessage) => void>();
  const watchers = new Map<string, () => void>();
  const channel: BackupChannel = {
    post(message) {
      for (const listener of [...listeners]) listener(message);
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  const registry: ActiveViewRegistry = {
    register: async () => () => {},
    listActive: async () => ['project'],
    activeOwnerLock: async () => undefined,
    acquireOwnerLock: async (name) => () => watchers.get(name)?.(),
    watchOwnerGone(name, gone) {
      watchers.set(name, gone);
      return () => watchers.delete(name);
    },
  };
  return { channel, registry, watchers, folder: 'test' };
}

for (const end of ['release', 'owner exit']) {
  test(`late backup failure after ${end} cannot unlock the next Suspend or remove its watcher`, async (t) => {
    const options = viewChannel();
    const { channel, watchers } = options;
    const write = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    let locked = false;
    let writes = 0;
    const unregister = await registerEditorBackupView('project', {
      setCaptureLocked(value) { locked = value; },
      listDirty: () => [{ id: 'untitled:Draft', revision: 1, untitled: true }],
      async backupCopy() {
        if (++writes === 1) {
          started.resolve();
          await write.promise;
        }
      },
      flushStorage: async () => {},
    }, options);
    t.after(unregister);
    channel.post({ type: 'backup-prepare', targetViewId: 'project', requestId: 'old', ownerLockName: 'old-owner' });
    await started.promise;
    assert.ok(locked);
    if (end === 'release') channel.post({ type: 'backup-release', requestId: 'old' });
    else watchers.get('old-owner')!();
    assert.equal(locked, false);
    await withConfirmedEditorBackups(options, async ({ views }) => {
      assert.equal(views[0]?.copies[0]?.id, 'untitled:Draft');
      assert.ok(locked);
      write.reject(new Error('Late failure'));
      await setImmediate();
      assert.ok(locked, 'editing must remain blocked until the second commit completes');
      assert.equal(watchers.size, 1);
    });
    assert.equal(locked, false);
    assert.equal(watchers.size, 0);
  });
}

test('a current backup failure still cancels Suspend and releases the editor', async (t) => {
  const options = viewChannel();
  let locked = false;
  t.after(await registerEditorBackupView('project', {
    setCaptureLocked(value) { locked = value; },
    listDirty: () => [{ id: 'file:///work', revision: 1, untitled: false }],
    async backupCopy() { throw new Error('Write failed'); },
    flushStorage: async () => {},
  }, options));
  await assert.rejects(withConfirmedEditorBackups(options, async () => assert.fail('unexpected commit')), /Write failed/);
  assert.equal(locked, false);
  assert.equal(options.watchers.size, 0);
});

for (const [stage, detail, expected] of [
  ['hold', 'Editor connection busy.', 'Editor connection busy.'],
  ['hold', 'Close the environment editor before suspending.', 'Close the environment editor before suspending.'],
  ['hold', 'Editor connection busy. /private/project', 'Editor connection unavailable.'],
  ['flush', 'Editor connection busy.', 'Could not save unsaved editor changes.'],
  ['flush', 'ENOSPC /private/project', 'Not enough space for a checkpoint.'],
  ['write', 'Could not write /private/project', 'Could not save unsaved editor changes.'],
] as const) {
  test(`Suspend reports the failing ${stage} step with ${detail}`, async (t) => {
    const options = viewChannel();
    let locked = false;
    const { bridge, setCaptureLocked } = captureWithEditorLink({
      async flushStorage() { if (stage === 'flush') throw new Error(detail); },
    } as WorkbenchBackupBridge, value => { locked = value; }, async (_, hold) => {
      if (hold) throw new Error(detail);
    }, error => assert.fail(String(error)));
    t.after(await registerEditorBackupView('project', {
      setCaptureLocked,
      listDirty: () => stage === 'write' ? [{ id: 'untitled:Draft', revision: 1, untitled: true }] : [],
      async backupCopy() { throw new Error(detail); },
      flushStorage: bridge.flushStorage,
    }, options));
    await assert.rejects(withConfirmedEditorBackups(options, async () => assert.fail('unexpected commit')), error => {
      assert.equal(formatFailureReason(error, 'suspend'), expected);
      return true;
    });
    assert.equal(locked, false);
    assert.equal(options.watchers.size, 0);
  });
}

test('a peer cannot substitute arbitrary details for an editor connection message', async (t) => {
  const options = viewChannel();
  t.after(options.channel.subscribe(message => {
    if (message.type === 'backup-prepare') {
      options.channel.post({
        type: 'backup-reply', requestId: message.requestId, viewId: message.targetViewId,
        ok: false, source: 'editor-link', reason: 'Editor connection busy. ENOSPC /private/project',
      });
    }
  }));
  await assert.rejects(withConfirmedEditorBackups(options, async () => assert.fail('unexpected commit')), {
    message: 'Editor connection unavailable.',
  });
});

test('a released capture stops after its pending write returns', async (t) => {
  const options = viewChannel();
  const write = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  const writes: string[] = [];
  t.after(await registerEditorBackupView('project', {
    setCaptureLocked() {},
    listDirty: () => ['one', 'two'].map((id) => ({ id, revision: 1, untitled: true })),
    async backupCopy({ id }) {
      writes.push(id);
      started.resolve();
      await write.promise;
    },
    flushStorage: async () => {},
  }, options));
  options.channel.post({ type: 'backup-prepare', targetViewId: 'project', requestId: 'old', ownerLockName: 'old-owner' });
  await started.promise;
  options.channel.post({ type: 'backup-release', requestId: 'old' });
  write.resolve();
  await setImmediate();
  assert.deepEqual(writes, ['one']);
});
