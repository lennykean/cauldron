import assert from 'node:assert/strict';
import { resolveObjectURL } from 'node:buffer';
import { readTar } from '../../extension/container-tools/agents/tar.ts';
import { offerOlderDrafts } from '../web/older-drafts.ts';
import { nativeDrafts } from './native-drafts.ts';
import test, { type TestContext } from 'node:test';
import { HotExitDrafts, restoreGenerationBackupsWithServices } from '../overlay/src/vs/code/browser/chromeExtension/editor-backup-restore-core.ts';
import type { VerifyHotExit, WorkbenchBackupBridge, WorkbenchCopyCleanEvent } from '../overlay/src/vs/code/browser/chromeExtension/editor-backup-types.ts';
import { checkpointBackups, editorCheckpointView, EditorLinkLifecycle, prepareEditorRecovery } from '../web/checkpoint-backups.ts';
import { prepareViewBackups, webActiveViewRegistry, type DirtyCopySnapshot } from '../web/editor-backup-barrier.ts';
import { BackupRecoveryConflictError, opfsPendingEditorRecoveryStore, runPendingEditorStartupRecovery } from '../web/editor-backup-recovery.ts';
import { BackupStoreCorruptError, opfsEditorBackupStore, selectRestorableCopies, type VersionedBackupRecord } from '../web/editor-backup-store.ts';
import { attachWorkbenchBackupView, createLiveWorkbenchBackupParticipant } from '../web/vscode-backup-participant.ts';

const folder = 'cauldron';
const workspaceId = 'workspace-Cauldron';
const id = 'untitled:Untitled-1';
const workspaceView = (name: string) => name.startsWith('workspace:') ? name : `workspace:${workspaceId}:${name}`;
const keysOf = (records: readonly VersionedBackupRecord[]) => records.map(record => record.backupKey);

function localCleanupStorage(t: TestContext) {
  const events = new EventTarget();
  const storage = Object.assign(Object.create(null), {
    getItem(key: string) { return storage[key] ?? null; },
    setItem(key: string, value: string) { storage[key] = value; },
    removeItem(key: string) { delete storage[key]; },
  });
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'window', { value: Object.assign(events, { localStorage: storage }), configurable: true });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'window', previous);
    else Reflect.deleteProperty(globalThis, 'window');
  });
  return { storage, events, pending: () => Object.keys(storage).filter(name => name.startsWith('cauldron-editor-cleanup:')) };
}

type WriteStep = 'open' | 'write' | 'close' | 'move';

// One disposable OPFS directory. Keep the real metadata, payload checks and workspace lock.
function localStore(t: TestContext) {
  const files = new Map<string, Blob>();
  let failure: { step: WriteStep; skip: number } | undefined;
  function fail(step: WriteStep, skip = 0) {
    failure = { step, skip };
  }
  function check(step: WriteStep) {
    if (failure?.step !== step || failure.skip-- > 0) return;
    failure = undefined;
    throw new DOMException('Disk full', 'QuotaExceededError');
  }
  function file(name: string) {
    return {
      name, kind: 'file',
      getFile: async () => files.get(name)!,
      async createWritable() {
        check('open');
        let data: Blob;
        return {
          async write(bytes: string | ArrayBuffer) { check('write'); data = new Blob([bytes]); },
          async close() { check('close'); files.set(name, data); },
          async abort() {},
        };
      },
      async move(to: unknown, destination: string) {
        assert.equal(to, dir);
        check('move');
        files.set(destination, files.get(name)!);
        files.delete(name);
      },
    };
  }
  const dir = {
    async getFileHandle(name: string, options?: { create: boolean }) {
      if (!files.has(name) && options?.create) files.set(name, new Blob());
      if (!files.has(name)) throw new DOMException('Missing', 'NotFoundError');
      return file(name);
    },
    async removeEntry(name: string) { files.delete(name); },
    async *values() { for (const name of files.keys()) yield file(name); },
  };
  const storage = { getDirectory: async () => ({ getDirectoryHandle: async () => dir }) };
  const previous = Object.getOwnPropertyDescriptor(navigator, 'storage');
  Object.defineProperty(navigator, 'storage', { value: storage, configurable: true });
  t.after(() => {
    if (previous) Object.defineProperty(navigator, 'storage', previous);
    else Reflect.deleteProperty(navigator, 'storage');
  });
  const store = opfsEditorBackupStore(folder);
  const pending = opfsPendingEditorRecoveryStore(folder);
  function participant(viewId: string, content: string, restored?: readonly VersionedBackupRecord[]) {
    return createLiveWorkbenchBackupParticipant({
      viewId: workspaceView(viewId), store, listActiveViews: async () => [],
      listLiveDirty: () => [{ id, revision: 1, untitled: true, hotExitKeys: restored && keysOf(restored) }],
      persistVsCodeBackup: async () => content,
      flushStorage: async () => {},
      setCaptureLocked() {},
    });
  }
  async function restore(copies: DirtyCopySnapshot[], existing?: { bytes: Uint8Array; meta?: Record<string, unknown> }) {
    const manifest = { barrierRequestId: 'request', capturedAt: 1, views: [], restorable: copies };
    await pending.schedule({ workspaceId, recoveryId: 'request', requestedAt: 1, manifest });
    return open(existing);
  }
  async function open(existing?: { bytes: Uint8Array; meta?: Record<string, unknown> }) {
    const writes: string[] = [];
    const outcome = await runPendingEditorStartupRecovery({
      folder, workspaceId, store,
      bridge: {
        listDirty: () => [], captureCopy: async () => assert.fail(), flushStorage: async () => {},
        onDidClean: () => () => {},
        restoreGenerationBackups: entries => restoreGenerationBackupsWithServices({
          dirtyWorkingCopies: () => [], getBackups: async () => existing ? [{ id, typeId: '' }] : [],
          hasBackupSync: item => item.id === id && !!existing,
          onDidChangeDirty: () => ({ dispose() {} }), onDidChangeContent: () => ({ dispose() {} }),
          resolveBackup: async item => item.id === id ? existing : undefined, flushStorage: async () => {},
          backup: async (_, bytes, meta) => {
            writes.push(new TextDecoder().decode(bytes));
            existing = { bytes, meta };
          },
        }, entries),
      },
    });
    return { outcome, writes, existing };
  }
  return { store, pending, participant, restore, open, files, fail };
}

const draft = { viewId: workspaceView('first'), id, revision: 1, untitled: true, content: 'draft' };
const diskFull = { name: 'QuotaExceededError' };

for (const step of ['open', 'write', 'close', 'move'] as const) {
  test(`failed draft payload ${step} leaves no incomplete slot`, async t => {
    const { store, files, fail } = localStore(t);
    fail(step);
    await assert.rejects(store.writeBackup(draft), diskFull);
    assert.equal(files.size, 0);
    const retry = await store.writeBackup(draft);
    assert.equal((await store.readBackup(retry.backupKey))?.text, draft.content);
  });

  test(`failed draft metadata ${step} allows another project to checkpoint and the same draft to retry`, async t => {
    const { store, files, fail } = localStore(t);
    const other = await store.writeBackup({ ...draft, viewId: 'workspace:other:a' });
    fail(step, 1); // Payload succeeds first.
    await assert.rejects(store.writeBackup(draft), diskFull);
    const checkpoint = checkpointBackups(folder);
    const copies = await checkpoint(async manifest => manifest.restorable);
    assert.deepEqual(copies?.map(copy => copy.backupKey), [other.backupKey]);
    assert.equal(files.size, 3);
    const before = new Map(files);
    const retry = await store.writeBackup(draft);
    const bin = retry.backupKey + '.bin';
    assert.equal(files.get(bin), before.get(bin));
    assert.equal((await store.readBackup(retry.backupKey))?.text, draft.content);
  });

  test(`failed discard ${step} leaves drafts available and an earlier discard intact`, async t => {
    const { store, files, fail } = localStore(t);
    for (const revision of [1, 2]) {
      const latest = await store.writeBackup({ ...draft, revision });
      const before = new Map(files);
      fail(step);
      await assert.rejects(store.discardCopy(draft.viewId, id), diskFull);
      assert.deepEqual((await store.listRestorable()).map(copy => copy.backupKey), [latest.backupKey]);
      assert.deepEqual(files, before);
      await store.discardCopy(draft.viewId, id);
      assert.deepEqual(await store.listRestorable(), []);
    }
  });

  test(`failed pending recovery ${step} allows a retry without changing another workspace`, async t => {
    const { store, pending, files, fail, restore } = localStore(t);
    await store.writeBackup(draft);
    const other = {
      workspaceId: 'other', recoveryId: 'other', requestedAt: 1,
      manifest: { barrierRequestId: 'other', capturedAt: 1, views: [] },
    };
    await pending.schedule(other);
    const before = new Map(files);
    const copies = await store.listRestorable();
    fail(step);
    await assert.rejects(restore(copies), diskFull);
    assert.equal(await pending.read(workspaceId), undefined);
    assert.deepEqual(files, before);
    assert.deepEqual((await restore(copies)).writes, [draft.content]);
    assert.deepEqual(await pending.read('other'), other);
  });
}

test('empty published metadata still blocks checkpoint and retry', async t => {
  const { store, files } = localStore(t);
  const { backupKey } = await store.writeBackup(draft);
  const name = backupKey + '.meta.json';
  files.set(name, new Blob());
  assert.deepEqual((await store.scan()).corrupt, [name]);
  await assert.rejects(store.listRestorable(), BackupStoreCorruptError);
  await assert.rejects(store.writeBackup(draft), BackupStoreCorruptError);
  assert.equal(files.get(name)?.size, 0);
});

function captureArchive(t: TestContext, blockFirst = false) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'document');
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'document', previous);
    else Reflect.deleteProperty(globalThis, 'document');
    sessionStorage.removeItem('cauldron-older-drafts:' + folder);
  });
  let attempts = 0;
  let archive: Blob | undefined;
  const link = { href: '', download: '', click() {
    attempts++;
    if (blockFirst && attempts === 1) throw new Error('download blocked');
    archive = resolveObjectURL(this.href);
  } };
  Object.defineProperty(globalThis, 'document', { configurable: true, value: { createElement: () => link } });
  return {
    link, attempts: () => attempts,
    async contents() {
      assert.ok(archive);
      const result = new Map<string, string>();
      for await (const { path, content } of readTar(archive.stream())) result.set(path, await new Response(content).text());
      return result;
    },
  };
}

for (const source of ['Hot Exit', 'IndexedDB read', 'Checkpoint']) {
  test('unreadable older ' + source + ' records warn once without a download action', async t => {
    const { files, participant } = localStore(t);
    localCleanupStorage(t);
    const capture = captureArchive(t);
    const native = new Map<string, string>();
    nativeDrafts(t, native);
    if (source !== 'Checkpoint') {
      native.set('/User/Backups/container-web/file/123', 'missing preamble');
      if (source === 'IndexedDB read') t.mock.method(native, 'get', () => { throw new Error('Read failed'); });
    } else {
      const { copies } = await prepareViewBackups(participant('workspace:container-web:damaged', 'old'));
      files.set(copies[0].backupKey + '.bin', new Blob(['damaged']));
    }
    t.mock.method(console, 'warn', () => {});
    const messages: string[][] = [];
    const ui = { showInformationMessage: async (...args: string[]) => { messages.push(args); return undefined; } };
    await offerOlderDrafts(folder, ui, () => true);
    await offerOlderDrafts(folder, ui, () => true);
    assert.deepEqual(messages, [['Older drafts unreadable.']]);
    assert.equal(capture.attempts(), 0);
  });
}

for (const broken of ['IndexedDB', 'cleanup receipt', 'cleanup shape']) {
  test('a failed ' + broken + ' leaves the other store available as a partial archive', async t => {
    const { participant } = localStore(t);
    const { storage } = localCleanupStorage(t);
    const capture = captureArchive(t);
    await prepareViewBackups(participant('workspace:container-web:old', 'from checkpoint'));
    nativeDrafts(t, new Map([['/User/Backups/container-web/file/123', 'file:///root/note {"typeId":""}\nfrom native']]));
    if (broken === 'IndexedDB') t.mock.method(indexedDB, 'databases', async () => { throw new Error('read denied'); });
    else storage.setItem('cauldron-editor-cleanup:cauldron:error', broken === 'cleanup receipt' ? '{' : '{}');
    t.mock.method(console, 'warn', () => {});
    const messages: string[][] = [];
    await offerOlderDrafts(folder, {
      async showInformationMessage(...args: string[]) {
        messages.push(args);
        return messages.length === 1 ? args[1] : undefined;
      },
    }, () => true);
    assert.deepEqual(messages, [['Older container drafts available.', 'Download drafts'], ['Some drafts could not be copied.']]);
    assert.equal(capture.link.download, 'cauldron-drafts-partial.tar');
    const entries = await capture.contents();
    assert.deepEqual([...entries.keys()], ['draft-1', 'index.json']);
    assert.equal(entries.get('draft-1'), broken === 'IndexedDB' ? 'from checkpoint' : 'from native');
  });
}

test('an unreadable older record allows another check of a temporarily inaccessible store', async t => {
  const { participant } = localStore(t);
  localCleanupStorage(t);
  const capture = captureArchive(t);
  await prepareViewBackups(participant('workspace:container-web:old', 'later available'));
  nativeDrafts(t, new Map([['/User/Backups/container-web/file/123', 'missing preamble']]));
  t.mock.method(navigator.storage, 'getDirectory', async () => { throw new Error('temporarily unavailable'); }, { times: 1 });
  t.mock.method(console, 'warn', () => {});
  const messages: string[][] = [];
  await offerOlderDrafts(folder, {
    async showInformationMessage(...args: string[]) {
      messages.push(args);
      return messages.length === 1 ? args[1] : undefined;
    },
  }, () => true);
  assert.deepEqual(messages, [
    ['Older draft check failed.', 'Try Again'],
    ['Older container drafts available.', 'Download drafts'],
  ]);
  assert.equal(capture.attempts(), 0, 'retrying a check must not start a download');
});

test('older draft downloads contain only intact closed plain-container records and leave both stores unchanged', async t => {
  const { store, files } = localStore(t);
  const { storage } = localCleanupStorage(t);
  const busy = 'workspace:container-busy:open';
  const release = await webActiveViewRegistry(folder).register(busy);
  t.after(release);
  const write = (viewId: string, content = 'other') => store.writeBackup({ viewId, id, revision: 1, untitled: true, content });
  await write('workspace:environment-web:a');
  await write('workspace:plain-container-A:b');
  await write(busy);
  const saved = await write('workspace:container-web:saved');
  await store.markCopyCleaned(saved.viewId, id, 'save');
  const discarded = await write('workspace:container-web:discarded');
  await store.discardCopy(discarded.viewId, id);
  const queued = await write('workspace:container-web:queued');
  storage.setItem('cauldron-editor-cleanup:cauldron:q', JSON.stringify({ viewId: queued.viewId, id, reason: 'save', typeId: '', keys: [queued.backupKey] }));
  t.mock.method(console, 'warn', () => {});
  const native = new Map<string, string | Uint8Array>([
    ['/User/Backups/environment-web/file/123', 'file:///work {"typeId":""}\nproject'],
    ['/User/Backups/plain-container-A/file/123', 'file:///work {"typeId":""}\nnew'],
    ['/User/Backups/container-busy/file/123', 'file:///work {"typeId":""}\nbusy'],
    ['/User/History/container-web/file/123', 'file:///root/note {"typeId":""}\nhistory'],
  ]);
  const reads = nativeDrafts(t, native);
  const messages: string[][] = [];
  const ui = { showInformationMessage: async (message: string, ...actions: string[]) => {
    messages.push([message, ...actions]);
    assert.ok(messages.length <= 3);
    return actions[0];
  } };
  const offer = () => offerOlderDrafts(folder, ui, () => true);
  await offer();
  assert.deepEqual(messages, [], 'nothing to recover');
  assert.deepEqual(reads, []);

  const damaged = await write('workspace:container-web:damaged');
  files.set(damaged.backupKey + '.bin', new Blob(['wrong bytes']));
  native.set('/User/Backups/container-web/file/123', 'missing preamble');

  const original = await write('workspace:container-web:closed', 'older checkpoint');
  native.set('/User/Backups/container-web/file/-3ec8f5e7', new TextEncoder().encode('file:///../../note {"typeId":"","cauldronCheckpointKeys":["key"]}\n#!older native\n'));
  const before = new Map(files);
  const capture = captureArchive(t, true);
  t.mock.method(console, 'error', () => {});
  await offerOlderDrafts(folder, ui, () => false);
  assert.deepEqual(messages, []);
  await offer();
  assert.deepEqual(messages, [
    ['Older container drafts available.', 'Download drafts'],
    ['Draft download failed.', 'Try Again'],
    ['Some drafts could not be copied.'],
  ]);
  assert.equal(capture.link.download, 'cauldron-drafts-partial.tar');
  const result = await capture.contents();
  assert.deepEqual([...result.keys()], ['draft-1', 'draft-2', 'index.json']);
  assert.equal(result.get('draft-1'), '#!older native\n');
  assert.equal(result.get('draft-2'), 'older checkpoint');
  assert.deepEqual(JSON.parse(result.get('index.json')!), [
    { file: 'draft-1', container: 'web', resource: 'file:///../../note', source: 'Hot Exit' },
    { file: 'draft-2', container: 'web', resource: id, source: 'Checkpoint', capturedAt: original.capturedAt },
  ]);
  assert.deepEqual(files, before);
  await offer();
  assert.equal(capture.attempts(), 2);
});

test('a checkpoint alone offers recovery and stays private if its owner reopens before download', async t => {
  const { store, participant } = localStore(t);
  localCleanupStorage(t);
  const owner = 'workspace:container-web:legacy';
  await prepareViewBackups(participant(owner, 'older draft'));
  const original = await store.listRestorable();
  const messages: string[] = [];
  t.mock.method(Storage.prototype, 'getItem', () => { throw new Error('Session storage blocked'); });
  t.mock.method(console, 'error', () => {});
  await offerOlderDrafts(folder, {
    async showInformationMessage(message, action) {
      messages.push(message);
      if (messages.length !== 1) return undefined;
      t.after(await webActiveViewRegistry(folder).register(owner));
      return action;
    },
  }, () => true);
  assert.deepEqual(messages, ['Older container drafts available.', 'Draft download failed.']);
  assert.deepEqual(await store.listRestorable(), original);
});

test('a closed project can wait through two resumes with exactly the same drafts', async t => {
  const { store, pending, participant } = localStore(t);
  for (const view of ['a', 'b']) await prepareViewBackups(participant(`workspace:${workspaceId}:${view}`, 'same'));
  const copies = await store.listRestorable();
  const resume = (generation: number, restorable: DirtyCopySnapshot[]) => prepareEditorRecovery(folder, {
    kind: 'resumed', generation, savedAt: generation, pause: 0, lostRuns: [],
    editorBackups: { barrierRequestId: `request-${generation}`, capturedAt: generation, views: [], restorable },
  });
  await resume(1, copies);
  const first = await pending.read(workspaceId);
  assert.equal(first?.recoveryId, 'request-1');
  await resume(2, copies.toReversed());
  assert.deepEqual(await pending.read(workspaceId), first);

  await assert.rejects(resume(3, copies.slice(1)), BackupRecoveryConflictError);
  await assert.rejects(resume(4, [copies[0], copies[0]]), BackupRecoveryConflictError);
  await assert.rejects(resume(5, [copies[0], { ...copies[1], revision: 2 }]), BackupRecoveryConflictError);
  await prepareViewBackups(participant(`workspace:${workspaceId}:c`, 'different'));
  await assert.rejects(resume(6, await store.listRestorable()), BackupRecoveryConflictError);
  assert.deepEqual(await pending.read(workspaceId), first);
  assert.equal(await pending.clearIfMatches(workspaceId, 'request-1'), true);
});

test('a second suspend after editing a restored draft carries just the replacement', async t => {
  const { store, participant, restore } = localStore(t);
  await prepareViewBackups(participant('first', 'original'));
  const original = await store.listRestorable();
  const { outcome } = await restore(original);
  assert.equal(outcome.status, 'restored');
  const next = participant('second', 'edited', outcome.restored);
  const { copies } = await prepareViewBackups(next);
  const closed = await store.listRestorable(new Set([workspaceView('second')]));
  const again = await restore([...copies.map(copy => ({ ...copy, viewId: workspaceView('second') })), ...closed]);
  assert.equal(again.outcome.status, 'restored');
  assert.deepEqual(again.writes, ['edited']);
  assert.equal((await store.readBackup(original[0].backupKey!))?.text, 'original');
  assert.deepEqual((await store.listRestorable()).map(copy => copy.viewId), [workspaceView('second')]);
});

for (const reason of ['save', 'discard'] as const) {
  test(`immediate close after ${reason} keeps the draft out of a peer checkpoint`, async t => {
    const { store } = localStore(t);
    const handoff = localCleanupStorage(t);
    const owner = `workspace:${workspaceId}:closing`;
    const lock = `cauldron-editor-backup-store:${folder}`;
    const queued = Promise.withResolvers<void>();
    const closed = new AbortController();
    let clean!: (event: WorkbenchCopyCleanEvent) => void;
    const view = await attachWorkbenchBackupView({
      folder, viewId: owner, setCaptureLocked() {},
      store: {
        ...store,
        async markCopyCleaned(...args) {
          // Simulate the browser cancelling this document's lock request on teardown.
          queued.resolve();
          await navigator.locks.request(lock, { signal: closed.signal }, () => {});
          await store.markCopyCleaned(...args);
        },
      },
      bridge: {
        listDirty: () => [{ id, typeId: '', revision: 1, untitled: true }],
        captureCopy: async () => ({ typeId: '', bytes: new TextEncoder().encode('same'), persistHotExit: async () => {} }),
        flushStorage: async () => {}, restoreGenerationBackups: async () => assert.fail(),
        onDidClean(listener) { clean = listener; return () => {}; },
      },
    });
    t.after(view.dispose);
    assert.ok(view.registered);
    const checkpoint = checkpointBackups(folder);
    const first = await checkpoint(async manifest => manifest.views[0].copies[0]);
    const peer = await store.writeBackup({
      viewId: `workspace:${workspaceId}:other`, id, revision: 1, untitled: true, content: 'same',
    });
    await navigator.locks.request(lock, async () => {
      clean({ id, typeId: '', reason });
      assert.equal(handoff.pending().length, 1, 'handoff must precede async OPFS work');
      await queued.promise;
      view.dispose();
      closed.abort();
    });
    const next = await checkpoint(async manifest => manifest);
    assert.deepEqual(next.views, []);
    assert.deepEqual(next.restorable?.map(copy => copy.backupKey), [peer.backupKey]);
    assert.equal((await store.readBackup(first.backupKey!))?.text, 'same');
    assert.equal(handoff.pending().length, 0);
  });

  test(`a ${reason} after ordinary Hot Exit reload stays clean at the next suspend`, async t => {
    const { store, participant, open } = localStore(t);
    const a = `workspace:${workspaceId}:a`;
    const b = `workspace:${workspaceId}:b`;
    const { copies } = await prepareViewBackups(participant(a, 'earlier edit'));
    const hotExitKey = copies[0].backupKey!;
    // The engine is still running. Only VS Code restores this draft in B.
    assert.equal((await open()).outcome.status, 'none');
    let clean!: (event: WorkbenchCopyCleanEvent) => void;
    let dirty = true;
    const bridge: WorkbenchBackupBridge = {
      listDirty: () => dirty ? [{ id, revision: 1, typeId: '', untitled: true, hotExitKeys: [hotExitKey] }] : [],
      captureCopy: async () => assert.fail(), flushStorage: async () => {},
      restoreGenerationBackups: async () => assert.fail(),
      onDidClean(listener) { clean = listener; return () => {}; },
    };
    const view = await attachWorkbenchBackupView({ viewId: b, folder, store, bridge, setCaptureLocked() {} });
    t.after(view.dispose);
    assert.ok(view.registered);
    dirty = false;
    clean({ id, typeId: '', reason, hotExitKeys: [hotExitKey] });
    const editorBackups = await checkpointBackups(folder)(async manifest => manifest);
    await prepareEditorRecovery(folder, { kind: 'resumed', generation: 2, savedAt: 2, pause: 0, lostRuns: [], editorBackups });
    const { outcome, writes } = await open();
    assert.deepEqual(writes, []);
    assert.equal(outcome.status, 'none');
    assert.equal((await store.readBackup(hotExitKey))?.text, 'earlier edit');
  });

  test(`a ${reason} cleans only the recovered keys, including identical copies from two views`, async t => {
    const { store, participant, restore } = localStore(t);
    for (const view of ['first', 'second']) await prepareViewBackups(participant(view, 'same'));
    const originals = await store.listRestorable();
    const { outcome } = await restore(originals);
    assert.equal(outcome.status, 'restored');
    await prepareViewBackups(participant('independent', 'different'));
    await participant('new', 'same').markCleaned(id, reason, '', keysOf(outcome.restored));
    assert.deepEqual((await store.listRestorable()).map(copy => copy.viewId), [workspaceView('independent')]);
    for (const copy of originals) assert.equal((await store.readBackup(copy.backupKey!))?.text, 'same');
  });
}

test('resume finishes a closed Hot Exit discard before scheduling the previous generation', async t => {
  const { store, participant, pending } = localStore(t);
  const handoff = localCleanupStorage(t);
  const viewId = `workspace:${workspaceId}:first`;
  const { copies } = await prepareViewBackups(participant(viewId, 'same'));
  const closing = createLiveWorkbenchBackupParticipant({
    folder, viewId: `workspace:${workspaceId}:closing`, listActiveViews: async () => [],
    store: { ...store, async scan() { throw new Error('Document closed'); } },
    listLiveDirty: () => [], persistVsCodeBackup: async () => assert.fail(),
    flushStorage: async () => {}, setCaptureLocked() {},
  });
  await assert.rejects(closing.markCleaned(id, 'discard', '', [copies[0].backupKey!]), /Document closed/);
  assert.equal(handoff.pending().length, 1);
  await prepareEditorRecovery(folder, {
    kind: 'resumed', generation: 1, savedAt: 1, pause: 0, lostRuns: [],
    editorBackups: { barrierRequestId: 'original', capturedAt: 1, views: [{ viewId, requestId: 'original', copies }] },
  });
  assert.equal(await pending.read(workspaceId), undefined);
  assert.equal(handoff.pending().length, 0);
  assert.deepEqual(await store.listRestorable(), []);
  assert.equal((await store.readBackup(copies[0].backupKey!))?.text, 'same');
});

for (const mixed of [false, true]) {
  test(`discarding a conflicting Hot Exit copy retires ${mixed ? 'only that pending entry' : 'the pending handoff'}`, async t => {
    const { store, pending, participant, restore, open } = localStore(t);
    const handoff = localCleanupStorage(t);
    const viewId = `workspace:${workspaceId}:first`;
    const { copies } = await prepareViewBackups(participant(viewId, 'earlier'));
    const key = copies[0].backupKey!;
    if (mixed) await store.writeBackup({ viewId, id: 'file:///work/other', revision: 1, untitled: false, content: 'other' });
    const native = new HotExitDrafts();
    const model = {};
    native.checkpoint(model, key);
    const refused = await restore(await store.listRestorable(), {
      bytes: new TextEncoder().encode('new edit'), meta: native.metadata(model),
    });
    assert.equal(refused.outcome.status, 'refused');
    assert.deepEqual(refused.writes, []);
    const closing = createLiveWorkbenchBackupParticipant({
      folder, viewId: `workspace:${workspaceId}:closing`, listActiveViews: async () => [],
      store: { ...store, async scan() { throw new Error('Document closed'); } },
      listLiveDirty: () => [], persistVsCodeBackup: async () => assert.fail(),
      flushStorage: async () => {}, setCaptureLocked() {},
    });
    await assert.rejects(closing.markCleaned(id, 'discard', '', [key]), /Document closed/);
    if (!mixed) {
      await checkpointBackups(folder)(async () => {});
      assert.ok((await store.scan()).discardedKeys.has(key));
    }
    const delivered = await open();
    assert.deepEqual(delivered.writes, mixed ? ['other'] : []);
    assert.equal(delivered.outcome.status, mixed ? 'restored' : 'none');
    assert.equal(await pending.read(workspaceId), undefined);
    assert.equal(handoff.pending().length, 0);
    assert.equal((await store.readBackup(key))?.text, 'earlier');
  });
}

for (const blocked of [false, true]) {
  test(`cleanup protection lasts until durable acknowledgment with local storage ${blocked ? 'full' : 'available'}`, async t => {
    const { store } = localStore(t);
    const { storage, events, pending } = localCleanupStorage(t);
    if (blocked) {
      storage.setItem = () => { throw new DOMException('Full', 'QuotaExceededError'); };
      t.mock.method(console, 'warn', () => {});
    }
    const canLeave = () => events.dispatchEvent(new Event('beforeunload', { cancelable: true }));
    const queued = Promise.withResolvers<void>();
    const proceed = Promise.withResolvers<void>();
    const live = createLiveWorkbenchBackupParticipant({
      folder, viewId: `workspace:${workspaceId}:same`,
      store: {
        ...store,
        async markCopyCleaned(...args) {
          queued.resolve();
          await proceed.promise;
          return store.markCopyCleaned(...args);
        },
      },
      listLiveDirty: () => [{ id, revision: 1, untitled: true }],
      persistVsCodeBackup: async () => 'original', flushStorage: async () => {}, setCaptureLocked() {},
    });
    const first = await prepareViewBackups(live);
    const cleaning = live.markCleaned(id, 'save');
    await queued.promise;
    assert.equal(pending().length, blocked ? 0 : 1);
    assert.equal(canLeave(), !blocked);
    proceed.resolve();
    await cleaning;
    assert.equal(pending().length, 0);
    assert.ok(canLeave());
    assert.deepEqual(await store.listRestorable(), []);
    await prepareViewBackups(live);
    const next = await checkpointBackups(folder)(async manifest => manifest);
    assert.deepEqual(next.restorable?.map(copy => copy.backupKey), [first.copies[0].backupKey]);
  });
}

test('a Hot Exit edit replaces its exact checkpoint, leaving an identical independent draft available', async t => {
  const { store } = localStore(t);
  const id = 'file:///work/index.ts';
  const typeId = '';
  const checkpoint = checkpointBackups(folder);
  let metadata: Record<string, unknown> | undefined;
  async function mount(view: string, model: object, hotExit: HotExitDrafts, content: string) {
    const attachment = await attachWorkbenchBackupView({
      folder, store, viewId: `workspace:${workspaceId}:${view}`, setCaptureLocked() {},
      bridge: {
        listDirty: () => [{ id, typeId, revision: 1, untitled: false, hotExitKeys: hotExit.source(model) }],
        async captureCopy() {
          return {
            bytes: new TextEncoder().encode(content), typeId,
            async persistHotExit(key) {
              hotExit.checkpoint(model, key);
              metadata = hotExit.metadata(model, { mtime: 12 });
            },
          };
        },
        flushStorage: async () => {}, restoreGenerationBackups: async () => assert.fail(), onDidClean: () => () => {},
      },
    });
    t.after(attachment.dispose);
    assert.ok(attachment.registered);
    return attachment;
  }

  const a = await mount('first', {}, new HotExitDrafts(), 'same');
  const original = await checkpoint(async manifest => manifest.views[0].copies[0]);
  a.dispose();
  const independent = await store.writeBackup({
    viewId: `workspace:${workspaceId}:peer`, id, typeId, revision: 1, untitled: false, content: 'same',
  });
  const hotExit = new HotExitDrafts();
  const model = {};
  let consumed!: () => void;
  const restored = await hotExit.resolve(model, metadata, { on(_, done) { consumed = done; } });
  assert.deepEqual(restored, { mtime: 12 });
  assert.equal(hotExit.source(model), undefined);
  consumed();
  assert.deepEqual(hotExit.source(model), [original.backupKey]);
  assert.equal(hotExit.source({}), undefined);
  assert.deepEqual(hotExit.metadata(model, restored), metadata);

  await mount('second', model, hotExit, 'edited');
  const next = await checkpoint(async manifest => manifest);
  const replacement = next.views[0].copies[0];
  assert.deepEqual(next.restorable?.map(copy => copy.backupKey), [independent.backupKey]);
  assert.deepEqual((await store.readBackup(replacement.backupKey!))?.meta.replaces, [original.backupKey]);
  assert.deepEqual(metadata?.cauldronCheckpointKeys, [replacement.backupKey]);
  assert.deepEqual(hotExit.clean(model), [original.backupKey]);
  assert.equal(hotExit.metadata(model), undefined);
});

test('a failed checkpoint leaves Hot Exit linked to the last durable slot', async t => {
  const { store } = localStore(t);
  let revision = 1;
  const persisted: string[] = [];
  const live = createLiveWorkbenchBackupParticipant({
    viewId: `workspace:${workspaceId}:first`,
    store: {
      ...store,
      async writeBackup(input) {
        if (input.revision === 2) throw new Error('OPFS write failed');
        return store.writeBackup(input);
      },
    },
    listLiveDirty: () => [{ id, revision, untitled: true }],
    persistVsCodeBackup: async () => ({
      bytes: new TextEncoder().encode(String(revision)), typeId: '',
      async persistHotExit(key) {
        assert.ok(await store.readBackup(key));
        persisted.push(key);
      },
    }),
    flushStorage: async () => {}, setCaptureLocked() {},
  });
  const first = await prepareViewBackups(live);
  revision++;
  await assert.rejects(prepareViewBackups(live), /OPFS write failed/);
  assert.deepEqual(persisted, [first.copies[0].backupKey]);
});

for (const source of ['requested', 'replacement', 'untagged', 'unread']) {
  test(`pending delivery grants ownership only on native stream consumption (${source})`, async t => {
    const { store, pending, participant } = localStore(t);
    const { events } = localCleanupStorage(t);
    const a = `workspace:${workspaceId}:first`;
    const b = `workspace:${workspaceId}:other`;
    const original = (await prepareViewBackups(participant(a, 'pending'))).copies[0].backupKey!;
    const manifest = { barrierRequestId: 'request', capturedAt: 1, views: [], restorable: await store.listRestorable() };
    await pending.schedule({ workspaceId, recoveryId: 'request', requestedAt: 1, manifest });
    let verify!: VerifyHotExit;
    let clean!: (event: WorkbenchCopyCleanEvent) => void;
    const view = editorCheckpointView(folder, message => assert.fail(message), new EditorLinkLifecycle(), async () => {});
    t.after(() => { events.dispatchEvent(new Event('pagehide')); });
    await view.run({
      listDirty: () => [], captureCopy: async () => assert.fail(), flushStorage: async () => {},
      async restoreGenerationBackups(entries) { assert.deepEqual(entries.map(entry => entry.backupKey), [original]); },
      verifyHotExitWith(listener) { verify = listener; return () => {}; },
      onDidClean(listener) { clean = listener; return () => {}; },
    }, workspaceId);
    assert.equal(await pending.read(workspaceId), undefined);
    // Another window may replace the shared native entry after the handoff but before the model reads it.
    const other = (await prepareViewBackups(participant(b, 'another draft'))).copies[0].backupKey!;
    const model = {};
    const hotExit = new HotExitDrafts();
    const key = source === 'replacement' ? other : original;
    await hotExit.resolve(model, source === 'untagged' ? undefined : { cauldronCheckpointKeys: [key] },
      { on(_, done) { if (source !== 'unread') done(); } }, keys => verify(id, '', keys));
    clean({ id, reason: 'save', typeId: '', hotExitKeys: hotExit.clean(model) });
    events.dispatchEvent(new Event('pagehide'));
    const next = await checkpointBackups(folder)(async manifest => manifest);
    const expected = source === 'requested' ? [other] : source === 'replacement' ? [original] : [original, other];
    assert.deepEqual(next.restorable?.map(copy => copy.backupKey).sort(), expected.sort());
  });
}

for (const failure of ['scan', 'mark', 'mark after Discard', 'persistent']) {
  test(`a second Save retries the exact restored draft after failed cleanup (${failure})`, async t => {
    const { store, participant, restore } = localStore(t);
    const handoff = localCleanupStorage(t);
    const a = workspaceView('first');
    const b = workspaceView('reopened');
    const original = (await prepareViewBackups(participant(a, 'draft'))).copies[0].backupKey!;
    const restored = await restore(await store.listRestorable());
    assert.equal(restored.outcome.status, 'restored');
    const registry = webActiveViewRegistry(folder);
    const close = await registry.register(b);
    t.after(close);
    let blocked = true;
    const cleaned: unknown[] = [];
    const live = createLiveWorkbenchBackupParticipant({
      folder, viewId: b, listActiveViews: () => registry.listActive(),
      store: {
        ...store,
        async scan() {
          if (blocked && failure === 'scan') throw new Error('Storage unavailable');
          return store.scan();
        },
        async markCopyCleaned(...args) {
          if (args[0] === a && blocked) throw new Error('Storage unavailable');
          await store.markCopyCleaned(...args);
          cleaned.push(args);
        },
      },
      listLiveDirty: () => [], persistVsCodeBackup: async () => assert.fail(),
      flushStorage: async () => {}, setCaptureLocked() {},
    });
    const hotExit = new HotExitDrafts();
    const model = {};
    await hotExit.resolve(model, restored.existing?.meta, { on(_, done) { done(); } }, keys => live.verifyHotExit(id, '', keys));
    assert.deepEqual(hotExit.source(model), [original]);
    const reason = failure === 'mark after Discard' ? 'discard' : 'save';
    await assert.rejects(live.markCleaned(id, reason, '', hotExit.clean(model)), /Storage unavailable/);
    const receipts = handoff.pending();
    assert.equal(receipts.length, 1);
    await assert.rejects(prepareViewBackups(live), /Storage unavailable/);
    // This independent edit of the same URI has no claim on any other slot.
    const other = await store.writeBackup({ viewId: a, id, revision: 2, untitled: true, content: 'later draft' });
    assert.equal(hotExit.source(model), undefined);
    blocked = failure === 'persistent';
    const saved = live.markCleaned(id, 'save', '', hotExit.clean(model));
    if (blocked) {
      await assert.rejects(saved, /Storage unavailable/);
      await assert.rejects(prepareViewBackups(live), /Storage unavailable/);
      assert.deepEqual(handoff.pending(), receipts);
    } else {
      await saved;
      assert.deepEqual((await prepareViewBackups(live)).copies, []);
      assert.deepEqual(handoff.pending(), []);
    }
    close();
    const next = await checkpointBackups(folder)(async manifest => manifest);
    assert.deepEqual(next.restorable?.map(copy => copy.backupKey), [other.backupKey]);
    assert.deepEqual(handoff.pending(), []);
    assert.equal((await store.readBackup(original))?.text, 'draft');
    if (!blocked) assert.deepEqual(cleaned, [[a, id, reason, '', [original]]]);
  });
}

test('interrupted cleanup cannot claim a live Hot Exit owner after that owner closes', async t => {
  const { store, participant } = localStore(t);
  const handoff = localCleanupStorage(t);
  const owner = `workspace:${workspaceId}:first`;
  const { copies } = await prepareViewBackups(participant(owner, 'unsaved'));
  const key = copies[0].backupKey!;
  let active = [owner];
  const closing = createLiveWorkbenchBackupParticipant({
    folder, viewId: `workspace:${workspaceId}:closing`, listActiveViews: async () => active,
    store: { ...store, async scan() { throw new Error('Document closed'); } },
    listLiveDirty: () => [], persistVsCodeBackup: async () => assert.fail(),
    flushStorage: async () => {}, setCaptureLocked() {},
  });
  await assert.rejects(closing.markCleaned(id, 'discard', '', [key]), /Document closed/);
  active = [];
  const next = await checkpointBackups(folder)(async manifest => manifest);
  assert.deepEqual(next.restorable?.map(copy => copy.backupKey), [key]);
  assert.equal(handoff.pending().length, 0);
});

test('a shared Hot Exit stream can adopt only owners already closed when it resolves', async t => {
  const { store, participant } = localStore(t);
  const { pending } = localCleanupStorage(t);
  const a = `workspace:${workspaceId}:first`;
  const active = (await prepareViewBackups(participant(a, 'same'))).copies[0].backupKey!;
  const closed = (await prepareViewBackups(participant(`workspace:${workspaceId}:other`, 'same'))).copies[0].backupKey!;
  const closeA = await webActiveViewRegistry(folder).register(a);
  t.after(closeA);
  let verify!: VerifyHotExit;
  let clean!: (event: WorkbenchCopyCleanEvent) => void;
  const closing = await attachWorkbenchBackupView({
    folder, viewId: `workspace:${workspaceId}:closing`, setCaptureLocked() {},
    store: { ...store, async scan() { throw new Error('Document closed'); } },
    bridge: {
      listDirty: () => [], captureCopy: async () => assert.fail(), flushStorage: async () => {},
      restoreGenerationBackups: async () => assert.fail(),
      verifyHotExitWith(listener) { verify = listener; return () => {}; },
      onDidClean(listener) { clean = listener; return () => {}; },
    },
  });
  t.after(closing.dispose);
  const hotExit = new HotExitDrafts();
  const model = {};
  await hotExit.resolve(model, { cauldronCheckpointKeys: [active, closed] }, { on(_, done) { done(); } },
    keys => verify(id, '', keys));
  assert.deepEqual(hotExit.source(model), [closed]);
  closeA();
  clean({ id, typeId: '', reason: 'discard', hotExitKeys: hotExit.clean(model) });
  assert.equal(pending().length, 1, 'verified handoff must precede asynchronous work');
  closing.dispose();
  const next = await checkpointBackups(folder)(async manifest => manifest);
  assert.deepEqual(next.restorable?.map(copy => copy.backupKey), [active]);
  assert.equal(pending().length, 0);
});

test('Hot Exit cleanup requires a tagged copy of the same workspace and type with a closed owner', async t => {
  const { store, participant } = localStore(t);
  const owner = `workspace:${workspaceId}:first`;
  const { copies } = await prepareViewBackups(participant(owner, 'same'));
  const original = await store.listRestorable();
  const key = copies[0].backupKey!;
  let active = [owner];
  function reopen(workspace = workspaceId) {
    return createLiveWorkbenchBackupParticipant({
      viewId: `workspace:${workspace}:second`, store, listActiveViews: async () => active,
      listLiveDirty: () => [], persistVsCodeBackup: async () => assert.fail(),
      flushStorage: async () => {}, setCaptureLocked() {},
    });
  }
  await reopen().markCleaned(id, 'save', '', [key]);
  active = [];
  await reopen().markCleaned(id, 'save', '');
  await reopen('other').markCleaned(id, 'save', '', [key]);
  await reopen().markCleaned(id, 'save', 'other', [key]);
  await reopen().markCleaned('untitled:Untitled-2', 'save', '', [key]);
  assert.deepEqual(await store.listRestorable(), original);
  await prepareViewBackups(participant(`workspace:${workspaceId}:third`, 'same'));
  await reopen().markCleaned(id, 'save', '', [key]);
  assert.deepEqual((await store.listRestorable()).map(copy => copy.viewId), [`workspace:${workspaceId}:third`]);
});

for (const prior of ['no entry', 'one matching slot']) {
  test(`an ordinary reload retains every pending owner when Hot Exit starts with ${prior}`, async t => {
    const { store, participant, restore } = localStore(t);
    const workspace = `workspace:${workspaceId}:`;
    for (const view of ['first', 'second']) await prepareViewBackups(participant(workspace + view, 'same'));
    const pending = await store.listRestorable();
    await prepareViewBackups(participant(workspace + 'independent', 'same'));
    const existing = new HotExitDrafts();
    const a = {};
    existing.checkpoint(a, pending[0].backupKey!);
    const recovered = await restore(pending, prior === 'no entry' ? undefined : {
      bytes: new TextEncoder().encode('same'), meta: existing.metadata(a, { mtime: 12 }),
    });
    assert.equal(recovered.outcome.status, 'restored');
    const repeated = await restore(pending.toReversed(), recovered.existing);
    assert.equal(repeated.outcome.status, 'restored');
    assert.deepEqual(repeated.writes, []);
    const hotExit = new HotExitDrafts();
    const c = {};
    const meta = await hotExit.resolve(c, recovered.existing?.meta, { on(_, done) { done(); } });
    assert.deepEqual(meta, prior === 'no entry' ? undefined : { mtime: 12 });
    const reopened = createLiveWorkbenchBackupParticipant({
      viewId: workspace + 'next', store, listActiveViews: async () => [],
      listLiveDirty: () => [], persistVsCodeBackup: async () => assert.fail(),
      flushStorage: async () => {}, setCaptureLocked() {},
    });
    await reopened.markCleaned(id, 'discard', '', hotExit.clean(c));
    assert.deepEqual((await store.listRestorable()).map(copy => copy.viewId), [workspace + 'independent']);
  });
}

for (const content of ['different', 'same']) {
  test(`existing Hot Exit from an independent owner with ${content} text stays intact`, async t => {
    const { store, participant, restore, pending } = localStore(t);
    await prepareViewBackups(participant('first', 'same'));
    const requested = await store.listRestorable();
    const independent = await prepareViewBackups(participant('independent', content));
    const native = new HotExitDrafts();
    const model = {};
    native.checkpoint(model, independent.copies[0].backupKey!);
    const existing = { bytes: new TextEncoder().encode(content), meta: native.metadata(model) };
    const result = await restore(requested, existing);
    assert.equal(result.outcome.status, 'refused');
    assert.match(result.outcome.error, /Pre-existing Hot Exit backup/);
    assert.deepEqual(result.writes, []);
    assert.deepEqual(result.existing, existing);
    assert.deepEqual((await pending.read(workspaceId))?.manifest.restorable, requested);
    assert.equal((await store.listRestorable()).length, 2);
  });
}

test('conflicting drafts from two tabs remain pending and intact', async t => {
  const { store, pending, participant, restore } = localStore(t);
  await prepareViewBackups(participant('left', 'one'));
  await prepareViewBackups(participant('right', 'two'));
  const originals = await store.listRestorable();
  const { outcome, writes } = await restore(originals);
  assert.equal(outcome.status, 'refused');
  assert.match(outcome.error, /Conflicting duplicate/);
  assert.deepEqual(writes, []);
  assert.deepEqual(await store.listRestorable(), originals);
  assert.deepEqual((await pending.read(workspaceId))?.manifest.restorable, originals);
});

test('an edit to a restored copy leaves another revision from the same closed view available', async t => {
  const { store, participant, restore } = localStore(t);
  await prepareViewBackups(participant('first', 'original'));
  const original = await store.listRestorable();
  await prepareViewBackups(participant('first', 'uncommitted'));
  const { outcome } = await restore(original);
  assert.equal(outcome.status, 'restored');
  const current = participant('second', 'new draft', outcome.restored);
  await prepareViewBackups(current);
  const remaining = await store.listRestorable(new Set([workspaceView('second')]));
  assert.equal(remaining.length, 1);
  assert.equal((await store.readBackup(remaining[0].backupKey!))?.text, 'uncommitted');
  await current.markCleaned(id, 'discard', '', keysOf(outcome.restored));
  assert.deepEqual(await store.listRestorable(), remaining);
});

test('metadata cannot replace a different file', async t => {
  const { store, participant } = localStore(t);
  await prepareViewBackups(participant('first', 'other draft'));
  const [other] = await store.listRestorable();
  await store.writeBackup({
    viewId: workspaceView('second'), id: 'untitled:Untitled-2', revision: 1, untitled: true, content: 'new',
    replaces: [other.backupKey!],
  });
  await assert.rejects(store.listRestorable(), /Invalid backup replacement/);
});

test('successive checkpoints of one continuously edited draft do not reintroduce an intermediate version', async t => {
  const { store, participant, restore } = localStore(t);
  let revision = 1;
  const live = createLiveWorkbenchBackupParticipant({
    viewId: workspaceView('first'), store,
    listLiveDirty: () => [{ id, revision, untitled: true }],
    persistVsCodeBackup: async () => String(revision),
    flushStorage: async () => {},
    setCaptureLocked() {},
  });
  const first = await prepareViewBackups(live);
  revision++;
  const second = await prepareViewBackups(live);
  const { outcome } = await restore(second.copies.map(copy => ({ ...copy, viewId: workspaceView('first') })));
  assert.equal(outcome.status, 'restored');
  await prepareViewBackups(participant('next', 'third', outcome.restored));
  assert.deepEqual((await store.listRestorable()).map(copy => copy.viewId), [workspaceView('next')]);
  assert.equal((await store.readBackup(first.copies[0].backupKey!))?.text, '1');
});

test('a reused first revision remains recoverable after both revisions were discarded', async t => {
  const { store } = localStore(t);
  let revision = 1;
  let content = 'A';
  const live = createLiveWorkbenchBackupParticipant({
    viewId: 'same', store,
    listLiveDirty: () => [{ id, revision, untitled: true }],
    persistVsCodeBackup: async () => content,
    flushStorage: async () => {},
    setCaptureLocked() {},
  });
  const first = await prepareViewBackups(live);
  revision = 2;
  content = 'B';
  await prepareViewBackups(live);
  await live.discardCopy(id);
  assert.deepEqual(await store.listRestorable(), []);
  revision = 1;
  content = 'A';
  await prepareViewBackups(live);
  assert.deepEqual((await store.listRestorable()).map(copy => copy.backupKey), [first.copies[0].backupKey]);
});

test('a reused successor follows its new predecessor after a save and reopen', async t => {
  const { store } = localStore(t);
  const put = (revision: number, content: string, replaces?: string[]) =>
    store.writeBackup({ viewId: 'same', id, revision, content, untitled: true, replaces });
  const a = await put(1, 'A');
  const b = await put(2, 'B', [a.backupKey]);
  await store.markCopyCleaned('same', id, 'save');
  const x = await put(1, 'X');
  await put(2, 'B', [x.backupKey]);
  assert.deepEqual((await store.listRestorable()).map(copy => copy.backupKey), [b.backupKey]);
});

test('discarding a restored chain keeps all earlier versions closed and unrelated copies available', async t => {
  const { store, participant, restore } = localStore(t);
  await prepareViewBackups(participant('first', 'A'));
  for (const viewId of ['second', 'third']) {
    const { outcome } = await restore(await store.listRestorable());
    assert.equal(outcome.status, 'restored');
    await prepareViewBackups(participant(viewId, viewId, outcome.restored));
  }
  const { outcome } = await restore(await store.listRestorable());
  assert.equal(outcome.status, 'restored');
  await prepareViewBackups(participant('first', 'different'));
  await participant('fourth', 'third').markCleaned(id, 'discard', '', keysOf(outcome.restored));
  const remaining = await store.listRestorable();
  assert.equal(remaining.length, 1);
  assert.equal((await store.readBackup(remaining[0].backupKey!))?.text, 'different');
});

test('a cross-view replacement cycle refuses selection without hiding all drafts', async t => {
  const { store, participant } = localStore(t);
  await prepareViewBackups(participant('first', 'A'));
  await prepareViewBackups(participant('second', 'B'));
  const [a, b] = await store.listAll();
  assert.throws(() => selectRestorableCopies([
    { ...a, replaces: [b.backupKey] }, { ...b, replaces: [a.backupKey] },
  ]), /Invalid backup replacement/);
});
