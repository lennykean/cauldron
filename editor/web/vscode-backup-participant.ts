// Bridges a real VS Code workbench view (private WorkbenchBackupBridge) to the shared
// two-phase EditorBackupBarrier and immutable content-addressed EditorBackupStore.

import type {
  VerifyHotExit,
  WorkbenchBackedUpPayload,
  WorkbenchBackupBridge,
  WorkbenchRestoreBackupEntry,
} from '../overlay/src/vs/code/browser/chromeExtension/editor-backup-types.ts';
import {
  registerEditorBackupView,
  webActiveViewRegistry,
  type ActiveViewRegistry,
  type BackupChannel,
  type EditorBackupManifest,
  type EditorBackupParticipant,
} from './editor-backup-barrier.ts';
import {
  assertManifestCopyMatchesPayload,
  BackupStoreCorruptError,
  type EditorBackupStore,
  type VersionedBackupRecord,
} from './editor-backup-store.ts';
import { cleanDraftHistory, rememberEditorCleanup, verifiedDrafts } from './editor-backup-cleanup.ts';

export interface WorkbenchDirtyCopy {
  id: string;
  revision: number;
  untitled: boolean;
  typeId?: string;
  hotExitKeys?: readonly string[];
}

export interface LiveWorkbenchBackupParticipant extends EditorBackupParticipant {
  verifyHotExit: VerifyHotExit;
  markCleaned(id: string, reason: 'save' | 'discard', typeId?: string, hotExitKeys?: readonly string[]): Promise<void>;
  discardCopy(id: string, typeId?: string): Promise<void>;
}

function validateDirtyCopies(raw: unknown): WorkbenchDirtyCopy[] {
  if (!Array.isArray(raw)) {
    throw new Error('Malformed dirty working copy list from workbench');
  }
  const validated: WorkbenchDirtyCopy[] = [];
  for (const item of raw) {
    const candidate = item as Partial<WorkbenchDirtyCopy> | null;
    if (
      !candidate ||
      typeof candidate !== 'object' ||
      typeof candidate.id !== 'string' ||
      candidate.id.trim().length === 0 ||
      typeof candidate.revision !== 'number' ||
      !Number.isSafeInteger(candidate.revision) ||
      candidate.revision < 0 ||
      typeof candidate.untitled !== 'boolean'
    ) {
      throw new Error('Malformed dirty working copy entry from workbench');
    }
    validated.push({
      id: candidate.id,
      revision: candidate.revision,
      untitled: candidate.untitled,
      ...(typeof candidate.typeId === 'string' ? { typeId: candidate.typeId } : {}),
      ...(Array.isArray(candidate.hotExitKeys) ? { hotExitKeys: candidate.hotExitKeys } : {}),
    });
  }
  return validated;
}

/**
 * Wraps the private VS Code `WorkbenchBackupBridge` + the single shared immutable `EditorBackupStore`
 * into an `EditorBackupParticipant`.
 * - Persists directly through VS Code's real `IWorkingCopyBackupService.backup(...)` inside `backupCopy`.
 * - Writes an immutable content-addressed `(viewId, id, revision, sha256)` slot into `EditorBackupStore`.
 * - Rejects malformed dirty copy responses rather than silently returning `[]`.
 */
export function createLiveWorkbenchBackupParticipant(options: {
  viewId: string;
  folder?: string;
  store: EditorBackupStore;
  listActiveViews?(): Promise<string[]>;
  listLiveDirty(): Promise<unknown> | unknown;
  persistVsCodeBackup(copy: WorkbenchDirtyCopy): Promise<WorkbenchBackedUpPayload | string | Uint8Array>;
  flushStorage(): Promise<void>;
  setCaptureLocked(locked: boolean): void;
}): LiveWorkbenchBackupParticipant {
  const { viewId, store, listLiveDirty, persistVsCodeBackup, flushStorage, setCaptureLocked } = options;
  let currentCopies = new Map<string, WorkbenchDirtyCopy>();
  // Monotonic sequence bumped synchronously on every clean event so in-flight backup writes that
  // started before a Save/Discard can be detected and bounded-cleaned without touching newer edits.
  let cleanSeq = 0;
  const lastCleanByScope = new Map<string, { seq: number; reason: 'save' | 'discard' }>();
  // Maps scope -> Map<backupKey, startedAtCleanSeq> for every key written by this participant.
  const keyEpochByScope = new Map<string, Map<string, number>>();
  // Per-scope unresolved cleanup errors so a cleanup success on unrelated file B NEVER clears a
  // prior cleanup failure on file A until A itself is resolved.
  const cleanupFailuresByScope = new Map<string, Error>();
  interface CleanupHandoff {
    sources?: readonly VersionedBackupRecord[];
    reason: 'save' | 'discard';
    done?: () => void;
  }
  const handoffs = new Map<string, Map<number, CleanupHandoff>>();
  let pendingCleanup: Promise<void> = Promise.resolve();

  const scopeOf = (id: string, typeId = '') => `${id}\0${typeId}`;

  // Pending delivery only writes the shared native slot. Another window may
  // replace it before this editor consumes the stream.
  const verifiedSources = new WeakMap<readonly string[], { scope: string; records: VersionedBackupRecord[] }>();
  const lastBackup = new Map<string, VersionedBackupRecord>();

  function knownSources(scope: string, keys?: readonly string[]) {
    const verified = keys && verifiedSources.get(keys);
    return verified?.scope === scope ? verified.records : undefined;
  }

  async function predecessors(id: string, typeId = '', hotExitKeys?: readonly string[]) {
    const restored = knownSources(scopeOf(id, typeId), hotExitKeys);
    if (restored || !hotExitKeys?.length || !options.listActiveViews || !viewId.startsWith('workspace:')) return restored;
    const active = new Set(await options.listActiveViews());
    active.add(viewId);
    return verifiedDrafts(store, { viewId, id, typeId, keys: hotExitKeys }, active);
  }

  const throwIfAnyCleanupFailed = () => {
    const firstFailure = cleanupFailuresByScope.values().next().value;
    if (firstFailure) {
      throw firstFailure;
    }
  };

  const enqueueBoundedStaleKeyCleanup = (
    id: string,
    typeId: string | undefined,
    scope: string,
    reason: 'save' | 'discard',
    backupKey: string,
    startedAtCleanSeq: number,
  ): Promise<void> => {
    const op = pendingCleanup.then(async () => {
      try {
        // Do not clean if a newer post-clean edit wrote the exact same immutable key.
        const recordedSeq = keyEpochByScope.get(scope)?.get(backupKey);
        const latestCleanSeq = lastCleanByScope.get(scope)?.seq ?? 0;
        if (recordedSeq !== undefined && recordedSeq >= latestCleanSeq) {
          return;
        }
        await store.markCopyCleaned(viewId, id, reason, typeId, [backupKey]);
      } catch (error) {
        let epochMap = keyEpochByScope.get(scope);
        if (!epochMap) {
          epochMap = new Map<string, number>();
          keyEpochByScope.set(scope, epochMap);
        }
        if ((epochMap.get(backupKey) ?? -1) < startedAtCleanSeq) {
          epochMap.set(backupKey, startedAtCleanSeq);
        }
        const err = error instanceof Error ? error : new Error(String(error));
        cleanupFailuresByScope.set(scope, err);
        throw err;
      }
    });
    pendingCleanup = op.catch(() => {});
    return op;
  };

  return {
    async verifyHotExit(id, typeId, keys) {
      const records = await predecessors(id, typeId, keys) ?? [];
      const eligible = records.map(record => record.backupKey);
      verifiedSources.set(eligible, { scope: scopeOf(id, typeId), records });
      return eligible;
    },
    async listDirty() {
      await pendingCleanup;
      throwIfAnyCleanupFailed();
      const live = validateDirtyCopies(await listLiveDirty());
      const byId = new Map<string, WorkbenchDirtyCopy>();
      for (const copy of live) {
        if (byId.has(copy.id)) {
          throw new Error(`Ambiguous dirty working copies sharing URI ${copy.id}`);
        }
        byId.set(copy.id, copy);
      }
      currentCopies = byId;
      return live.map((c) => ({ id: c.id, revision: c.revision, untitled: c.untitled }));
    },
    async backupCopy(copy) {
      await pendingCleanup;
      throwIfAnyCleanupFailed();
      const live = currentCopies.get(copy.id);
      if (!live || live.revision !== copy.revision) {
        throw new Error(`Dirty copy ${copy.id} changed before backup write`);
      }
      const startedAtCleanSeq = cleanSeq;
      // Snapshot the working copy once for both stores.
      const result = await persistVsCodeBackup(live);
      const isPayload =
        result !== null &&
        typeof result === 'object' &&
        !(result instanceof Uint8Array) &&
        'bytes' in result;
      const content = isPayload ? result.bytes : result;
      if (typeof content !== 'string' && !(content instanceof Uint8Array)) {
        throw new Error(`Dirty copy ${copy.id} produced no backup bytes`);
      }
      const resolvedTypeId = isPayload && result.typeId !== undefined ? result.typeId : live.typeId;
      const scope = scopeOf(live.id, resolvedTypeId ?? '');
      const prior = await predecessors(live.id, resolvedTypeId, live.hotExitKeys);
      // If a Save or Discard occurred on this scope while persistVsCodeBackup was in flight, abort
      // BEFORE writing stale bytes to EditorBackupStore so a newer re-edit cannot be polluted.
      const cleanBeforeWrite = lastCleanByScope.get(scope);
      if (cleanBeforeWrite && cleanBeforeWrite.seq > startedAtCleanSeq) {
        throw new Error(`Dirty copy ${live.id} was cleaned while backup was in flight`);
      }
      // Only this participant can establish continuous edits. Never infer that two
      // closed views or a reopened buffer share a history from revision numbers.
      const previous = lastBackup.get(scope);
      const replaces = previous && previous.revision < live.revision
        ? [previous.backupKey]
        : prior?.map(record => record.backupKey);
      const record = await store.writeBackup({
        viewId,
        id: live.id,
        revision: live.revision,
        untitled: live.untitled,
        content,
        replaces,
        ...(resolvedTypeId !== undefined ? { typeId: resolvedTypeId } : {}),
        ...(isPayload && result.meta !== undefined ? { meta: result.meta } : {}),
      });
      // If a Save or Discard occurred while store.writeBackup was in flight, bounded-clean ONLY this
      // stale backupKey (never unbounded, and never touching any newer edit) and reject the stale write.
      const cleanAfterWrite = lastCleanByScope.get(scope);
      if (cleanAfterWrite && cleanAfterWrite.seq > startedAtCleanSeq) {
        await enqueueBoundedStaleKeyCleanup(
          live.id,
          resolvedTypeId,
          scope,
          cleanAfterWrite.reason,
          record.backupKey,
          startedAtCleanSeq,
        );
        throw new Error(`Dirty copy ${live.id} was cleaned while backup was in flight`);
      }
      let epochMap = keyEpochByScope.get(scope);
      if (!epochMap) {
        epochMap = new Map<string, number>();
        keyEpochByScope.set(scope, epochMap);
      }
      epochMap.set(record.backupKey, startedAtCleanSeq);
      lastBackup.set(scope, record);
      // A failed immutable write must leave Hot Exit pointing to the last durable slot.
      if (isPayload) await result.persistHotExit(record.backupKey);
      return {
        backupKey: record.backupKey,
        byteLength: record.byteLength,
        sha256: record.sha256,
      };
    },
    flushStorage,
    setCaptureLocked,
    markCleaned(id: string, reason: 'save' | 'discard', typeId?: string, hotExitKeys?: readonly string[]) {
      const resolvedTypeId = typeId ?? '';
      const scope = scopeOf(id, resolvedTypeId);
      lastBackup.delete(scope);
      const eventSeq = ++cleanSeq;
      lastCleanByScope.set(scope, { seq: eventSeq, reason });
      const remember = (sources?: readonly VersionedBackupRecord[]) => {
        let done: (() => void) | undefined;
        if (options.folder && viewId.startsWith('workspace:')) {
          const keys = new Set(keyEpochByScope.get(scope)?.keys());
          for (const record of sources ?? []) keys.add(record.backupKey);
          done = rememberEditorCleanup(options.folder, { viewId, id, typeId: resolvedTypeId, reason, keys: [...keys] });
        }
        if (!done && !sources?.length) return;
        const entries = handoffs.get(scope) ?? new Map<number, CleanupHandoff>();
        entries.set(eventSeq, { sources, reason, done });
        handoffs.set(scope, entries);
      };
      // Only verified roots can outlive this document. Never let a later replay
      // decide whether a competing owner was active at the time of this event.
      const known = knownSources(scope, hotExitKeys);
      if (known || !hotExitKeys?.length) remember(known);
      const op = pendingCleanup.then(async () => {
        try {
          if (!known && hotExitKeys?.length) remember(await predecessors(id, resolvedTypeId, hotExitKeys));
          const epochMap = keyEpochByScope.get(scope);
          const keysToClean = new Set<string>();
          if (epochMap) {
            for (const [k, writtenAtSeq] of epochMap) {
              if (writtenAtSeq < eventSeq) {
                keysToClean.add(k);
              }
            }
          }
          // Discover any pre-existing on-disk keys for this exact (viewId, id, resolvedTypeId) scope
          // while strictly excluding other working-copy types and keys written at or after eventSeq.
          const scan = await store.scan();
          const { records, corrupt, discardedKeys } = scan;
          if (corrupt.length > 0) {
            throw new BackupStoreCorruptError(`Unreadable editor backup metadata: ${corrupt.join(', ')}`, corrupt);
          }
          for (const rec of records) {
            if (
              rec.viewId === viewId &&
              rec.id === id &&
              (rec.typeId ?? '') === resolvedTypeId &&
              !discardedKeys.has(rec.backupKey)
            ) {
              const recordedSeq = epochMap?.get(rec.backupKey);
              if (recordedSeq === undefined || recordedSeq < eventSeq) {
                keysToClean.add(rec.backupKey);
              }
            }
          }
          // Hot Exit gives us the source keys only on the first Save or Discard.
          // Retry any failed earlier events before acknowledging their receipts.
          const entries = handoffs.get(scope);
          if (entries) {
            for (const [seq, entry] of entries) {
              if (seq > eventSeq || !entry.sources?.length) continue;
              await cleanDraftHistory(store, scan, entry.sources, entry.reason);
              entry.sources = undefined;
            }
          }
          // Always pass explicit bounded onlyBackupKeys to store.markCopyCleaned.
          if (keysToClean.size > 0) {
            const boundedKeys = [...keysToClean];
            await store.markCopyCleaned(viewId, id, reason, resolvedTypeId, boundedKeys);
            if (epochMap) {
              for (const k of boundedKeys) {
                if ((epochMap.get(k) ?? Infinity) < eventSeq) {
                  epochMap.delete(k);
                }
              }
            }
          }
          if (entries) {
            for (const [seq, entry] of entries) {
              if (seq <= eventSeq) {
                entry.done?.();
                entries.delete(seq);
              }
            }
            if (!entries.size) handoffs.delete(scope);
          }
          cleanupFailuresByScope.delete(scope);
        } catch (error) {
          const err = error instanceof Error ? error : new Error(String(error));
          cleanupFailuresByScope.set(scope, err);
          throw err;
        }
      });
      pendingCleanup = op.catch(() => {});
      return op;
    },
    discardCopy(id: string, typeId?: string) {
      return this.markCleaned(id, 'discard', typeId);
    },
  };
}

export interface AttachWorkbenchBackupResult {
  registered: boolean;
  dispose(): void;
}

/**
 * Attaches a live VS Code workbench view to the backup barrier (called directly by `editor/web/page.ts`).
 * - If registration fails OR the private backup bridge is unavailable, keeps the editor usable while
 *   marking this view blocked in the registry so checkpoints/suspend REFUSE until this view closes.
 */
export async function attachWorkbenchBackupView(options: {
  viewId: string;
  folder: string;
  store: EditorBackupStore;
  bridge: WorkbenchBackupBridge | undefined;
  setCaptureLocked(locked: boolean): void;
  channel?: BackupChannel;
  registry?: ActiveViewRegistry;
}): Promise<AttachWorkbenchBackupResult> {
  const { viewId, folder, store, bridge, setCaptureLocked, channel } = options;
  const registry = options.registry ?? webActiveViewRegistry(folder);

  const blockAndStayUsable = async (): Promise<AttachWorkbenchBackupResult> => {
    const unmark = await registry.markBlocked?.(viewId);
    return {
      registered: false,
      dispose() {
        unmark?.();
      },
    };
  };

  if (!bridge) {
    return await blockAndStayUsable();
  }

  const participant = createLiveWorkbenchBackupParticipant({
    viewId,
    folder,
    store,
    listActiveViews: () => registry.listActive(),
    listLiveDirty: () => bridge.listDirty(),
    persistVsCodeBackup: (copy) => bridge.captureCopy(copy.id, copy.typeId),
    flushStorage: () => bridge.flushStorage(),
    setCaptureLocked,
  });

  const stopVerification = bridge.verifyHotExitWith?.(participant.verifyHotExit);
  const stopClean = bridge.onDidClean(({ id, typeId, reason, hotExitKeys }) => {
    // Do NOT swallow cleanup errors: participant.markCleaned records any failure and fails the next barrier safely.
    void participant.markCleaned(id, reason, typeId, hotExitKeys).catch(() => {});
  });

  try {
    const unregister = await registerEditorBackupView(viewId, participant, { folder, channel, registry });
    return {
      registered: true,
      dispose() {
        stopVerification?.();
        stopClean();
        unregister();
      },
    };
  } catch {
    stopVerification?.();
    stopClean();
    return await blockAndStayUsable();
  }
}

/**
 * Restores a selected committed generation's exact named and untitled backup bytes from
 * `EditorBackupStore` back into VS Code's real `IWorkingCopyBackupService`, leaving any newer
 * immutable slots in `EditorBackupStore` untouched and recoverable separately.
 */
export async function restoreEditorBackupsForManifest(
  bridge: WorkbenchBackupBridge,
  store: EditorBackupStore,
  manifest: EditorBackupManifest,
  viewId?: string,
): Promise<VersionedBackupRecord[]> {
  const allCopiesWithOwner: Array<{ copy: EditorBackupManifest['views'][number]['copies'][number]; ownerViewId?: string }> = [
    ...manifest.views.flatMap((view) => view.copies.map((copy) => ({ copy, ownerViewId: view.viewId }))),
    ...(manifest.restorable ?? []).map((copy) => ({ copy, ownerViewId: copy.viewId })),
  ];
  const copiesWithOwner = viewId
    ? allCopiesWithOwner.filter(({ ownerViewId }) => ownerViewId === viewId)
    : allCopiesWithOwner;

  if (viewId && copiesWithOwner.length === 0 && allCopiesWithOwner.length > 0) {
    throw new Error(`No matching backup entries for view ${viewId}`);
  }
  if (copiesWithOwner.length === 0) throw new Error('No matching editor backups.');

  const { discardedKeys, corrupt } = await store.scan();
  if (corrupt.length) throw new BackupStoreCorruptError('Unreadable editor backup metadata.', corrupt);
  const entries: WorkbenchRestoreBackupEntry[] = [];
  const restored: VersionedBackupRecord[] = [];
  for (const { copy, ownerViewId } of copiesWithOwner) {
    if (!copy.backupKey) {
      throw new Error(`Committed backup copy ${copy.id} has no immutable backupKey`);
    }
    const payload = await store.readBackup(copy.backupKey);
    if (!payload) {
      throw new Error(`Missing committed backup payload ${copy.backupKey} for ${copy.id}`);
    }
    assertManifestCopyMatchesPayload(copy, ownerViewId, payload);
    if (discardedKeys.has(copy.backupKey)) continue;
    restored.push(payload.meta);
    // The workbench accepts identical drafts from multiple views and refuses conflicting bytes.
    entries.push({
      id: copy.id,
      backupKey: copy.backupKey,
      typeId: payload.meta.typeId,
      bytes: payload.bytes,
      meta: payload.meta.meta,
    });
  }

  if (entries.length) await bridge.restoreGenerationBackups(entries);
  return restored;
}
