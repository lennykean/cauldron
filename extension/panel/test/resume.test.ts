import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { DurableProbe } from '../../../core/web/probe.ts';
import { planStartup } from '../../../core/web/startup.ts';
import type { WorkbenchBackupBridge } from '../../../editor/overlay/src/vs/code/browser/chromeExtension/editor-backup-types.ts';
import { captureWithEditorLink } from '../../../editor/web/checkpoint-backups.ts';
import { registerEditorBackupView, withConfirmedEditorBackups } from '../../../editor/web/editor-backup-barrier.ts';
import { DEFAULT_ENVIRONMENT_SETTINGS } from '../../../editor/web/environment-settings.ts';
import { filesOnlyWarning } from '../../../editor/web/suspend-policy.ts';
import { BackgroundLifecycleController, type ToolbarHost } from '../src/background-controller.ts';
import { OffscreenEngineManager } from '../src/offscreen-host.ts';
import { filesOnlyReason } from '../src/resume.ts';

const saved = { generation: 3, savedAt: 10 };
const ready = {
  ...saved, status: 'ready' as const, build: { kernel: 'k', emulators: {}, engineFormatVersion: 1 },
  disk: { diskId: 'disk', epoch: 1, stores: [] },
};
const newer = { ...saved, status: 'disk-newer' as const, reason: 'Disk changed' };

// A different owner can change the folder after the worker displayed a warning.
// Run the real startup plan at acquisition time with a mutable in-memory probe.
function fixture(checkpoint: DurableProbe['checkpoint']) {
  const disk: DurableProbe = { isColdInstall: false, explicitlyStopped: false, checkpoint };
  const starts: string[] = [];
  let epoch = 0;
  const host: ToolbarHost = {
    previous: Promise.resolve(undefined),
    async applyToolbar() {},
    async hasOffscreen() { return false; },
    async queryOffscreenPhase() { return undefined; },
    async restorePending() { return false; },
    async probeDurable() { return structuredClone(disk); },
    async loadSettings() { return { version: 1, settings: DEFAULT_ENVIRONMENT_SETTINGS }; },
    async startOffscreen(mode, generation, automatic, filesOnly, fallback) {
      const plan = planStartup(disk, mode, generation, automatic, filesOnly, fallback);
      const result = { hostId: 'test', epoch: ++epoch };
      if ('refused' in plan) return { ...result, ok: false, phase: 'suspended', error: 'Checkpoint changed.' };
      if (mode === 'resume') {
        return { ...result, ok: false, phase: 'suspended', filesOnlyGeneration: generation, error: 'Restore refused.' };
      }
      starts.push(mode);
      return { ...result, ok: true, phase: 'running' };
    },
    async suspendOffscreen() { throw new Error('Unexpected Suspend'); },
    async stopOffscreenExplicit() { throw new Error('Unexpected Stop'); },
    async closeOffscreen() {},
    async markExplicitStop() {},
    broadcastState() {},
  };
  const controller = new BackgroundLifecycleController(host);
  function intent() {
    const state = controller.snapshot();
    return { expectedGeneration: state.generation ?? null, expectedFilesOnly: filesOnlyReason(state) };
  }
  return { controller, disk, host, starts, intent };
}

test('the same generation with newer files needs a new Resume choice', async () => {
  const { controller, disk, starts, intent } = fixture({ ...saved, status: 'incompatible', reason: 'Build changed' });
  await controller.reconcile('view-open');
  const old = intent();
  disk.checkpoint = newer;
  const refused = await controller.resume(old);
  assert.deepEqual(starts, []);
  assert.equal(refused.ok, false);
  assert.equal(refused.snapshot.phase, 'suspended');
  assert.equal(refused.snapshot.message, filesOnlyWarning('disk-newer'));
  assert.equal(intent().expectedFilesOnly, 'disk-newer');
  assert.equal((await controller.resume(old)).ok, false, 'a queued click still targets the old warning');
  assert.equal((await controller.resume(intent())).ok, true);
  assert.deepEqual(starts, ['fresh']);
});

test('a refused restore permits opening files only while that same ready checkpoint remains', async () => {
  for (const changed of [false, true]) {
    const { controller, disk, starts, intent } = fixture(ready);
    await controller.reconcile('view-open');
    const restore = intent();
    assert.equal(restore.expectedFilesOnly, false);
    assert.equal((await controller.resume(restore)).ok, false);
    assert.equal(intent().expectedFilesOnly, 'ready');
    assert.equal((await controller.resume(restore)).ok, false, 'a duplicate restore cannot confirm a restart');
    if (changed) disk.checkpoint = newer;
    const result = await controller.resume(intent());
    assert.equal(result.ok, !changed);
    assert.deepEqual(starts, changed ? [] : ['fresh']);
    if (changed) assert.equal(intent().expectedFilesOnly, 'disk-newer');
  }
});

test('a refused stale generation refreshes the view for the next click', async () => {
  const { controller, disk, intent } = fixture(newer);
  await controller.reconcile('view-open');
  disk.checkpoint = { ...newer, generation: 4 };
  assert.equal((await controller.resume(intent())).ok, false);
  assert.equal(intent().expectedGeneration, 4);
  assert.equal((await controller.resume(intent())).ok, true);
});

test('an explicit Stop made while Resume was displayed wins over the old click', async () => {
  const { controller, disk, intent } = fixture(ready);
  await controller.reconcile('view-open');
  disk.explicitlyStopped = true;
  const result = await controller.resume(intent());
  assert.equal(result.ok, false);
  assert.equal(result.snapshot.phase, 'stopped');
  assert.equal(result.snapshot.explicitlyStopped, true);
});

test('the host publication can arrive after the response without clearing a newer Stop', async () => {
  const { controller, disk, intent } = fixture(ready);
  await controller.reconcile('view-open');
  disk.explicitlyStopped = true;
  await controller.resume(intent());
  await controller.onHostPhase('test', 'suspended', 1, {});
  assert.equal(controller.snapshot().phase, 'stopped');
  assert.equal(controller.toolbarState, 'stopped');
});

test('a committed Suspend with failed cleanup keeps the generation and reports the warning', async () => {
  const { controller, host, intent } = fixture(ready);
  await controller.onHostPhase('test', 'running', 1, {});
  host.suspendOffscreen = async () => ({
    hostId: 'test', epoch: 2, ok: true, phase: 'suspended',
    saved: { ...saved, cpuTime: 1, pause: 2, size: 3, cleanupError: 'Internal cleanup detail' },
  });
  const result = await controller.suspend();
  assert.equal(result.ok, true);
  assert.equal(result.snapshot.phase, 'suspended');
  assert.equal(result.snapshot.toolbarState, 'suspended');
  assert.equal(result.snapshot.message, 'Checkpoint saved, but cleanup failed.');
  assert.deepEqual(intent(), { expectedFilesOnly: false, expectedGeneration: saved.generation });
  await controller.reconcile('view-open');
  assert.equal(controller.snapshot().message, result.snapshot.message);
});

test('Suspend while an empty editor is opening reports the unavailable backup service', async () => {
  const { controller, host } = fixture(ready);
  await controller.onHostPhase('test', 'running', 1, {});
  host.queryOffscreenPhase = async () => ({ hostId: 'test', epoch: 2, phase: 'running' });
  host.suspendOffscreen = () => withConfirmedEditorBackups({
    folder: 'test',
    registry: {
      register: async () => () => {},
      listActive: async () => [],
      listBlocked: async () => ['opening'],
      acquireOwnerLock: async () => () => {},
      watchOwnerGone: () => () => {},
      activeOwnerLock: async () => undefined,
    },
  }, async () => { throw new Error('Checkpoint should not start'); });
  const result = await controller.suspend();
  assert.equal(result.ok, false);
  assert.equal(result.snapshot.toolbarState, 'running');
  assert.equal(result.error, 'Editor backups unavailable.');
});

test('the offscreen Suspend reply preserves only known editor connection failures', async (t) => {
  const { controller, host } = fixture(ready);
  const folder = crypto.randomUUID();
  let failure = '';
  const { bridge, setCaptureLocked } = captureWithEditorLink({
    flushStorage: async () => {},
  } as WorkbenchBackupBridge, () => {}, async (_, hold) => {
    if (hold && failure) throw new Error(failure);
  }, error => assert.fail(String(error)));
  t.after(await registerEditorBackupView('alpha', {
    setCaptureLocked, flushStorage: bridge.flushStorage, listDirty: () => [], backupCopy: async () => assert.fail(),
  }, { folder }));
  const manager = new OffscreenEngineManager({
    openCauldron: () => ({
      ready: Promise.resolve(), outcome: Promise.resolve({ kind: 'resumed', ...saved, pause: 1, lostRuns: [] }),
      async accept() {}, async connect() { throw new Error('No connection expected'); }, configureCheckpoints() {},
      suspend: () => withConfirmedEditorBackups({ folder }, async () => {
        assert.equal(failure, '');
        return { ...saved, cpuTime: 1, pause: 2, size: 3 };
      }),
      async stop() {},
    }),
    async beforeAttach() {}, publishPhase() {}, async markExplicitStopUnderLock() {},
    onEngineAttached() {}, onEngineDetached() {},
  });
  host.queryOffscreenPhase = async () => manager.queryPhase();
  host.suspendOffscreen = async () => structuredClone(await manager.suspend());
  await manager.start('resume', saved.generation);
  await controller.onHostPhase(manager.hostId, 'running', manager.queryPhase().epoch, {});
  for (const [detail, expected] of [
    ['Editor connection busy.', 'Editor connection busy.'],
    ['Close the environment editor before suspending.', 'Close the environment editor before suspending.'],
    ['Editor connection busy. /private/alpha', 'Editor connection unavailable.'],
  ]) {
    failure = detail;
    const result = await controller.suspend();
    assert.equal(result.ok, false);
    assert.equal(result.snapshot.toolbarState, 'running');
    assert.equal(result.error, expected);
  }
  failure = '';
  const retry = await controller.suspend();
  assert.equal(retry.ok, true);
  assert.equal(retry.error, undefined);
  assert.equal(retry.snapshot.phase, 'suspended');
  assert.equal(retry.snapshot.lastError, undefined);
});

test('a repaired settings read clears its warning without hiding a failed checkpoint', async () => {
  const { controller, host } = fixture(ready);
  host.loadSettings = async () => ({ version: 0, settings: DEFAULT_ENVIRONMENT_SETTINGS, error: 'Environment settings unreadable.' });
  await controller.reconcile('worker-wake');
  assert.ok(controller.snapshot().settingsError);
  await controller.onHostPhase('test', 'running', 1, { checkpointError: 'Could not save checkpoint.' });
  assert.equal(controller.snapshot().settingsError, undefined);
  assert.equal(controller.snapshot().checkpointError, 'Could not save checkpoint.');
});

for (const timing of ['before the reply', 'during the toolbar write']) {
  test(`a crash ${timing} defeats a stale Resume success`, { timeout: 5000 }, async () => {
    const { controller, host, intent } = fixture(ready);
    await controller.reconcile('view-open');
    const pending = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const icons: string[] = [];
    const pause = async () => {
      pending.resolve();
      await release.promise;
    };
    host.startOffscreen = async () => {
      await controller.onHostPhase('test', 'resuming', 1, {});
      await controller.onHostPhase('test', 'running', 2, saved);
      if (timing === 'before the reply') await pause();
      return { ok: true, hostId: 'test', epoch: 2, phase: 'running', ...saved };
    };
    host.applyToolbar = async ({ state }) => {
      if (timing === 'during the toolbar write' && state === 'running') await pause();
      icons.push(state);
    };

    const resumed = controller.resume(intent());
    await pending.promise;
    const crashed = controller.onHostPhase('test', 'problem', 3, {});
    release.resolve();
    const [result] = await Promise.all([resumed, crashed]);
    assert.equal(controller.snapshot().phase, 'problem');
    assert.equal(result.ok, false);
    assert.equal(result.error, 'Engine stopped unexpectedly.');
    assert.equal(result.snapshot.phase, 'problem');
    assert.equal(icons.at(-1), 'stopped');
    await controller.onHostPhase('test', 'running', 2, saved);
    assert.equal(controller.toolbarState, 'stopped');
  });
}

test('a crash while rolling back a failed Suspend leaves Retry available', { timeout: 5000 }, async () => {
  const { controller, host } = fixture(ready);
  await controller.onHostPhase('test', 'running', 1, {});
  const writing = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  host.suspendOffscreen = async () => ({ hostId: 'test', phase: 'running', ok: false, epoch: 3 });
  host.queryOffscreenPhase = async () => ({ hostId: 'test', phase: 'running', epoch: 3 });
  host.applyToolbar = async ({ state }) => {
    if (state !== 'running') return;
    writing.resolve();
    await release.promise;
  };

  const result = controller.suspend();
  await writing.promise;
  const crashed = controller.onHostPhase('test', 'problem', 4, {});
  release.resolve();
  const [failure] = await Promise.all([result, crashed]);
  assert.equal(failure.snapshot.phase, 'problem');
  assert.equal(failure.error, 'Engine stopped unexpectedly.');
  assert.equal(controller.toolbarState, 'stopped');
});

test('a recovered Stop marker does not hide the offscreen cleanup warning', async (t) => {
  const { controller, host } = fixture(ready);
  const logs = t.mock.method(console, 'error', () => {});
  const events: string[] = [];
  await controller.onHostPhase('test', 'running', 1, {});
  host.hasOffscreen = async () => true;
  host.stopOffscreenExplicit = async () => ({
    hostId: 'test', phase: 'stopped', epoch: 2, marked: false, ok: false, error: 'Close note failed',
  });
  host.closeOffscreen = async () => { events.push('closed'); };
  host.markExplicitStop = async (stopped) => { if (stopped) events.push('marked'); };
  const warning = await controller.onExplicitStop();
  assert.deepEqual(events, ['closed', 'marked']);
  assert.equal(controller.snapshot().phase, 'stopped');
  assert.equal(controller.snapshot().explicitlyStopped, true);
  assert.equal(warning, 'Cauldron stopped with errors.');
  assert.ok(logs.mock.calls.flatMap((call) => call.arguments).some((error) => error instanceof Error && error.message === 'Close note failed'));
});

test('a failed Stop marker retry reports an error after the engine closes', async () => {
  const { controller, host } = fixture(ready);
  await controller.onHostPhase('test', 'running', 1, {});
  host.hasOffscreen = async () => true;
  host.stopOffscreenExplicit = async () => { throw new Error('Close failed'); };
  host.markExplicitStop = async () => { throw new Error('Storage failed'); };
  await assert.rejects(controller.onExplicitStop(), /Storage failed/);
  assert.equal(controller.snapshot().phase, 'problem');
  assert.equal(controller.snapshot().lastError, 'Stop unconfirmed.');
  assert.notEqual(controller.snapshot().explicitlyStopped, true);
});

test('backup and restore refusals reach both startup and Resume unchanged', async (t) => {
  t.mock.method(console, 'error', () => {});
  for (const message of ['Backup or restore in progress.', 'Restore status unavailable.']) {
    for (const explicitlyStopped of [false, true]) {
      const { controller, host, disk, intent } = fixture(ready);
      disk.explicitlyStopped = explicitlyStopped;
      await controller.reconcile('view-open');
      host.startOffscreen = async () => { throw new Error(message); };
      const result = explicitlyStopped ? await controller.startFresh() : await controller.resume(intent());
      assert.equal(result.ok, false);
      assert.equal(result.snapshot.lastError, message);
      assert.equal(result.error, message);
    }
  }
});

test('an interrupted replacement takes precedence over Stop, Resume and automatic startup', async () => {
  for (const stopped of [true, false]) {
    const { controller, host, disk, intent } = fixture(ready);
    disk.explicitlyStopped = stopped;
    host.restorePending = async () => true;
    const probe = host.probeDurable;
    const work: string[] = [];
    host.probeDurable = async () => { work.push('probe'); return probe(); };
    host.startOffscreen = async () => { work.push('start'); throw new Error('Unexpected start'); };

    for (const trigger of ['worker-wake', 'browser-startup', 'view-open'] as const) {
      const result = await controller.reconcile(trigger);
      assert.equal(result.phase, 'restore-pending');
      assert.equal(result.toolbarState, 'stopped');
      assert.equal(result.action, 'stay-stopped');
    }
    assert.equal((await controller.startFresh()).ok, false);
    assert.equal((await controller.resume(intent())).ok, false);
    assert.deepEqual(work, []);

    host.restorePending = async () => false;
    const cleared = await controller.reconcile('view-open');
    assert.equal(cleared.phase, stopped ? 'stopped' : 'suspended');
    assert.deepEqual(work, ['probe']);
  }
});

test('an unreadable replacement marker fails before probing a partial disk', async (t) => {
  t.mock.method(console, 'error', () => {});
  const { controller, host } = fixture(ready);
  host.restorePending = async () => { throw new Error('OPFS read failed'); };
  const probes = t.mock.method(host, 'probeDurable');
  const result = await controller.reconcile('worker-wake');
  assert.equal(result.phase, 'problem');
  assert.equal(result.error, 'Restore status unavailable.');
  assert.equal(probes.mock.callCount(), 0);
});

test('a replacement detected after opening the panel switches both actions to recovery', async (t) => {
  t.mock.method(console, 'error', () => {});
  for (const explicitlyStopped of [true, false]) {
    const { controller, host, disk, intent } = fixture(ready);
    disk.explicitlyStopped = explicitlyStopped;
    await controller.reconcile('view-open');
    host.startOffscreen = async () => { throw new Error('Restore pending in editor.'); };
    const result = explicitlyStopped ? await controller.startFresh() : await controller.resume(intent());
    assert.equal(result.ok, false);
    assert.equal(result.snapshot.phase, 'restore-pending');
    assert.equal(result.snapshot.toolbarState, 'stopped');
  }
});

test('a delayed offscreen refusal cannot replace the recovery action with Resume', async (t) => {
  t.mock.method(console, 'error', () => {});
  const { controller, host, intent } = fixture(ready);
  await controller.reconcile('view-open');
  host.startOffscreen = async () => ({
    hostId: 'test', epoch: 2, ok: false, phase: 'suspended', error: 'Restore pending in editor.',
  });
  await controller.resume(intent());
  await controller.onHostPhase('test', 'suspended', 2, {});
  assert.equal(controller.snapshot().phase, 'restore-pending');
});

test('a committed Suspend can resume in the same offscreen document after close fails', async (t) => {
  const { controller, host, intent } = fixture(ready);
  const logs = t.mock.method(console, 'error', () => {});
  const manager = new OffscreenEngineManager({
    openCauldron() {
      return {
        ready: Promise.resolve(),
        outcome: Promise.resolve({ kind: 'resumed', ...saved, pause: 1, lostRuns: [] }),
        async accept() {},
        async connect() { throw new Error('No connection expected'); },
        configureCheckpoints() {},
        async suspend() { return { ...saved, cpuTime: 1, pause: 2, size: 3 }; },
        async stop() {},
      };
    },
    async beforeAttach() {},
    // Deliver the Suspend result before the older progress update.
    publishPhase(id, phase, epoch, meta) {
      if (phase !== 'suspending' && phase !== 'suspended') void controller.onHostPhase(id, phase, epoch, meta ?? {});
    },
    async markExplicitStopUnderLock() {},
    onEngineAttached() {},
    onEngineDetached() {},
  });
  host.hasOffscreen = async () => true;
  host.queryOffscreenPhase = async () => manager.queryPhase();
  host.startOffscreen = (...args) => manager.start(...args);
  host.suspendOffscreen = () => manager.suspend();
  host.closeOffscreen = async () => { throw new Error('Document still open'); };

  await manager.start('resume', saved.generation);
  const result = await controller.suspend();
  assert.equal(result.ok, true);
  await controller.onHostPhase(manager.hostId, 'suspending', manager.queryPhase().epoch - 1, {});
  assert.equal(controller.snapshot().phase, 'suspended');
  const resumed = await controller.resume(intent());
  assert.equal(manager.queryPhase().phase, 'running');
  assert.equal(resumed.ok, true);
  assert.equal(controller.toolbarState, 'running');
  assert.equal(result.snapshot.message, 'Checkpoint saved, but cleanup failed.');
  assert.ok(logs.mock.calls.some(({ arguments: args }) => args.join(' ').includes('Document still open')));
});

for (const [phase, before, after] of [['suspending', 'running', 'suspended'], ['resuming', 'suspended', 'running']] as const) {
  test(`a worker waking while ${phase} keeps the ${before} toolbar until confirmation`, async () => {
    for (const eventFirst of [false, true]) {
      const { controller, host } = fixture(ready);
      const icons: string[] = [];
      const broadcasts: string[] = [];
      host.hasOffscreen = async () => true;
      host.queryOffscreenPhase = async () => ({ hostId: 'test', epoch: 2, phase });
      host.applyToolbar = async ({ state }) => { icons.push(state); };
      host.broadcastState = ({ toolbarState }) => broadcasts.push(toolbarState);
      if (eventFirst) await controller.onHostPhase('test', phase, 2, {});

      const result = await controller.reconcile('worker-wake');
      assert.equal(result.action, 'attach');
      assert.equal(result.phase, phase);
      assert.equal(result.toolbarState, before);
      assert.ok(broadcasts.every((state) => state === before));
      await controller.onHostPhase('test', after, 3, saved);
      await controller.onHostPhase('test', phase, 2, {});
      assert.deepEqual(icons, [before, after]);
    }
  });
}

for (const scenario of ['in the same worker', 'after a worker wake', 'after a second close failure']) {
  test(`a failed close after explicit Stop allows one Start ${scenario}`, async (t) => {
    t.mock.method(console, 'error', () => {});
    const { host, disk, controller } = fixture(ready);
    const writing = Promise.withResolvers<void>();
    const blocked = Promise.withResolvers<void>();
    const failures = scenario === 'after a second close failure' ? 2 : 1;
    let worker = controller;
    let opens = 0;
    let closes = 0;
    const create = () => new OffscreenEngineManager({
      openCauldron() {
        ++opens;
        return {
          ready: Promise.resolve(),
          outcome: Promise.resolve({ kind: 'fresh-cold' }),
          async accept() {},
          async connect() { throw new Error('No connection expected'); },
          configureCheckpoints() {},
          async suspend() { throw new Error('Unexpected Suspend'); },
          async stop({ explicit } = {}) {
            writing.resolve();
            await blocked.promise;
            disk.explicitlyStopped = !!explicit;
          },
        };
      },
      async beforeAttach() {},
      publishPhase(id, phase, epoch, meta) { void worker.onHostPhase(id, phase, epoch, meta ?? {}); },
      async markExplicitStopUnderLock() { disk.explicitlyStopped = true; },
      onEngineAttached() {},
      onEngineDetached() {},
    });
    const first = create();
    let document: OffscreenEngineManager | undefined = first;
    host.hasOffscreen = async () => !!document;
    host.queryOffscreenPhase = async () => document?.queryPhase();
    host.stopOffscreenExplicit = () => document!.stopExplicit();
    host.closeOffscreen = async () => {
      if (++closes <= failures) throw new Error('Document still open');
      document = undefined;
    };
    const starts: string[] = [];
    host.startOffscreen = (...args) => {
      document ??= create();
      starts.push(document.hostId);
      return document.start(...args);
    };

    await first.start('fresh');
    const stale = first.queryPhase();
    const stopping = controller.onExplicitStop();
    await writing.promise;
    if (scenario === 'after a worker wake') {
      worker = new BackgroundLifecycleController(host);
      const early = await worker.reconcile('worker-wake');
      assert.equal(early.phase, 'problem');
      assert.equal(closes, 0, 'do not interrupt the marker write');
    }
    blocked.resolve();
    await assert.rejects(stopping, /Document still open/);
    assert.equal(disk.explicitlyStopped, true);
    assert.equal(controller.snapshot().lastError, 'Stop unconfirmed.');
    if (failures === 2) {
      assert.equal((await worker.reconcile('view-open')).phase, 'problem');
      assert.equal((await worker.startFresh()).ok, false);
      assert.deepEqual(starts, []);
    }
    assert.equal((await worker.reconcile('view-open')).phase, 'stopped');
    assert.equal(opens, 1);
    const [start, queued] = await Promise.all([worker.startFresh(), worker.startFresh()]);
    assert.equal(start.snapshot.phase, 'running');
    assert.equal(start.ok, true);
    assert.equal(queued.ok, false);
    assert.equal(opens, 2);
    assert.equal(closes, failures + 1);
    assert.equal(starts.length, 1);
    assert.notEqual(starts[0], first.hostId);
    await worker.onHostPhase(first.hostId, 'problem', stale.epoch + 1, {});
    assert.equal(worker.snapshot().phase, 'running');
    assert.equal(worker.toolbarState, 'running');
  });
}

test('a stale Start reply from an explicitly retired host cannot leave the panel starting', async (t) => {
  t.mock.method(console, 'error', () => {});
  const { controller, host } = fixture(ready);
  await controller.onHostPhase('old', 'running', 2, {});
  await controller.onExplicitStop();
  host.startOffscreen = async () => ({ hostId: 'old', ok: false, phase: 'stopped', epoch: 3, error: 'Cauldron was stopped.' });
  const result = await controller.startFresh();
  assert.equal(result.ok, false);
  assert.equal(result.snapshot.phase, 'problem');
  assert.equal(result.snapshot.lastError, 'Cauldron could not start.');
  assert.equal(controller.toolbarState, 'stopped');
});
