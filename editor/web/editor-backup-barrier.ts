// Manual Suspend and periodic checkpoints lock views through commit so the editor
// backups and engine state describe the same moment.

import { editorLinkMessage, SUSPEND_MESSAGES } from './suspend-policy.ts';

export class EditorLinkFailure extends Error {
  constructor(cause: unknown) {
    super(editorLinkMessage(cause) ?? SUSPEND_MESSAGES.editorUnavailable, { cause });
  }
}

export interface DirtyCopySnapshot {
  /** Owning view ID when serialized in `restorable` (optional in `views[].copies`). */
  viewId?: string;
  /** Stable identifier (resource URI or untitled ID). */
  id: string;
  /** Monotonic content revision of the buffer at the time backup was captured. */
  revision: number;
  untitled: boolean;
  /**
   * Optional immutable key inside the ONE editor backup store (scoped so a newer revision, a
   * reused revision after reopen, or a second view editing the same URI/untitled ID never
   * overwrites an earlier committed backup).
   */
  backupKey?: string;
  /** Optional SHA-256 hex digest of the persisted backup bytes. */
  sha256?: string;
  /** Optional exact UTF-8 byte length of the persisted backup bytes. */
  byteLength?: number;
}

export type BackupCopyMetadata = Partial<Pick<DirtyCopySnapshot, 'backupKey' | 'byteLength' | 'sha256'>>;

export interface EditorBackupParticipant {
  /** Returns all currently dirty named and untitled working copies with their live revisions. */
  listDirty(): Promise<readonly DirtyCopySnapshot[]> | readonly DirtyCopySnapshot[];
  /**
   * Durably backs up the given dirty copy WITHOUT saving over the original file.
   * Must resolve only after the backup for `copy.revision` is durably persisted.
   * Optionally returns immutable versioned slot metadata (`backupKey`, `byteLength`, `sha256`).
   */
  backupCopy(copy: DirtyCopySnapshot): Promise<BackupCopyMetadata | void>;
  /** Flushes workbench state/layout storage after all dirty copies are backed up. */
  flushStorage(): Promise<void>;
  /**
   * Capture-window edit guard: while locked (true), the view MUST reject/prevent edits and new untitled
   * buffers until released (false). Held across peer views and engine freeze until commit/abort.
   */
  setCaptureLocked(locked: boolean): void;
}

export interface BackupConfirmation {
  backedUpIds: string[];
  revisions: Record<string, number>;
  copies: DirtyCopySnapshot[];
}

export interface EditorBackupViewState {
  viewId: string;
  requestId: string;
  copies: DirtyCopySnapshot[];
}

export interface EditorBackupManifest {
  barrierRequestId: string;
  capturedAt: number;
  views: EditorBackupViewState[];
  /** Persisted restorable backups in the ONE store not currently open in any live view. */
  restorable?: DirtyCopySnapshot[];
}

const MAX_QUIESCE_PASSES = 3;

/**
 * Acquires the view's capture lock and durably backs up every dirty named and untitled buffer.
 * - On success: KEEPS the capture lock held until the caller releases it (after engine commit/abort).
 * - On failure: releases the capture lock immediately so the view remains usable, then rethrows.
 */
export async function prepareViewBackups(participant: EditorBackupParticipant, signal?: AbortSignal): Promise<BackupConfirmation> {
  signal?.throwIfAborted();
  participant.setCaptureLocked(true);
  try {
    for (let pass = 0; pass < MAX_QUIESCE_PASSES; pass++) {
      const before = await participant.listDirty();
      signal?.throwIfAborted();
      const snapshotRevisions: Record<string, number> = {};
      const slotMeta = new Map<string, BackupCopyMetadata>();
      for (const copy of before) snapshotRevisions[copy.id] = copy.revision;

      for (const copy of before) {
        const meta = await participant.backupCopy(copy);
        signal?.throwIfAborted();
        if (meta) slotMeta.set(copy.id, meta);
      }

      const after = await participant.listDirty();
      signal?.throwIfAborted();
      const unchanged =
        after.length === before.length &&
        after.every((copy) => snapshotRevisions[copy.id] === copy.revision);

      if (unchanged) {
        await participant.flushStorage();
        signal?.throwIfAborted();
        const finalDirty = await participant.listDirty();
        signal?.throwIfAborted();
        const stillUnchanged =
          finalDirty.length === before.length &&
          finalDirty.every((copy) => snapshotRevisions[copy.id] === copy.revision);
        if (stillUnchanged) {
          return {
            backedUpIds: Object.keys(snapshotRevisions),
            revisions: snapshotRevisions,
            copies: finalDirty.map((copy) => {
              const meta = slotMeta.get(copy.id);
              const backupKey = meta?.backupKey ?? copy.backupKey;
              const byteLength = meta?.byteLength ?? copy.byteLength;
              const sha256 = meta?.sha256 ?? copy.sha256;
              return {
                ...(copy.viewId !== undefined ? { viewId: copy.viewId } : {}),
                id: copy.id,
                revision: copy.revision,
                untitled: copy.untitled,
                ...(backupKey !== undefined ? { backupKey } : {}),
                ...(byteLength !== undefined ? { byteLength } : {}),
                ...(sha256 !== undefined ? { sha256 } : {}),
              };
            }),
          };
        }
      }
    }
    throw new Error('Unsaved editor changes kept changing during backup');
  } catch (error) {
    // The owner may have timed out while a write was pending. A retry now owns the lock.
    if (!signal?.aborted) participant.setCaptureLocked(false);
    throw error;
  }
}

export type BackupChannelMessage =
  | { type: 'backup-prepare'; requestId: string; targetViewId: string; ownerLockName: string }
  | {
      type: 'backup-reply';
      requestId: string;
      viewId: string;
      ok: boolean;
      reason?: string;
      source?: 'editor-link';
      backedUpIds?: string[];
      copies?: DirtyCopySnapshot[];
    }
  | { type: 'backup-release'; requestId: string };

export interface BackupChannel {
  post(message: BackupChannelMessage): void;
  subscribe(listener: (message: BackupChannelMessage) => void): () => void;
}

export interface ActiveViewRegistry {
  /** Registers this editor view asynchronously; resolves ONLY once registration is actually held. */
  register(viewId: string): Promise<() => void>;
  /** Lists all currently registered editor views. MUST throw (fail closed) if unavailable. */
  listActive(): Promise<string[]>;
  /** Acquires an exclusive coordinator lock held for the lifetime of the barrier; releases on disconnect. */
  acquireOwnerLock(ownerLockName: string): Promise<() => void>;
  /** Invokes `onGone` once `ownerLockName` is released (including coordinator crash/disconnect). */
  watchOwnerGone(ownerLockName: string, onGone: () => void): () => void;
  /** Returns the currently active ownerLockName if a barrier is in flight (so late-opening views lock immediately). */
  activeOwnerLock(): Promise<string | undefined>;
  /** Marks a live view that failed registration/participation so checkpoints refuse while it remains open. */
  markBlocked?(viewId: string): Promise<() => void>;
  /** Lists any open views that could not participate in backup registration. */
  listBlocked?(): Promise<string[]>;
}

const VIEW_LOCK_PREFIX = 'cauldron-editor-backup-view:';
const BLOCKED_LOCK_PREFIX = 'cauldron-editor-backup-blocked:';
const OWNER_LOCK_PREFIX = 'cauldron-editor-backup-owner:';

export function broadcastBackupChannel(folder: string): BackupChannel {
  if (typeof BroadcastChannel === 'undefined') {
    return { post() {}, subscribe: () => () => {} };
  }
  const name = `cauldron-editor-backup:${folder}`;
  return {
    post(message) {
      const ch = new BroadcastChannel(name);
      ch.postMessage(message);
      ch.close();
    },
    subscribe(listener) {
      const ch = new BroadcastChannel(name);
      ch.onmessage = ({ data }: MessageEvent<BackupChannelMessage>) => {
        if (
          data &&
          (data.type === 'backup-prepare' || data.type === 'backup-reply' || data.type === 'backup-release')
        ) {
          listener(data);
        }
      };
      return () => ch.close();
    },
  };
}

function requireWebLocks(override?: LockManager | null): LockManager {
  const locks = override !== undefined ? override : typeof navigator !== 'undefined' ? navigator.locks : undefined;
  if (!locks?.request || !locks?.query) {
    throw new Error('Editor backup lock registry is unavailable');
  }
  return locks;
}

/** Startup hands its lock to a live view. Check both, and any Suspend owner, in one snapshot. */
export async function editorBackupInUse(folder: string): Promise<boolean> {
  const prefixes = [VIEW_LOCK_PREFIX, BLOCKED_LOCK_PREFIX, OWNER_LOCK_PREFIX].map((prefix) => `${prefix}${folder}:`);
  const { held = [], pending = [] } = await requireWebLocks().query();
  return [...held, ...pending].some(({ name }) => prefixes.some((prefix) => name?.startsWith(prefix)));
}

export function webActiveViewRegistry(folder: string, locksOverride?: LockManager | null): ActiveViewRegistry {
  const viewPrefix = `${VIEW_LOCK_PREFIX}${folder}:`;
  const blockedPrefix = `${BLOCKED_LOCK_PREFIX}${folder}:`;
  const ownerPrefix = `${OWNER_LOCK_PREFIX}${folder}:`;

  return {
    async register(viewId: string): Promise<() => void> {
      const locks = requireWebLocks(locksOverride);
      let release!: () => void;
      const hold = new Promise<void>((resolve) => {
        release = resolve;
      });
      await new Promise<void>((resolveAcquired, rejectAcquired) => {
        void locks
          .request(`${viewPrefix}${viewId}`, () => {
            resolveAcquired();
            return hold;
          })
          .catch(rejectAcquired);
      });
      return () => release();
    },
    async listActive(): Promise<string[]> {
      const locks = requireWebLocks(locksOverride);
      const { held = [] } = await locks.query();
      return held
        .map(({ name }) => name ?? '')
        .filter((name) => name.startsWith(viewPrefix))
        .map((name) => name.slice(viewPrefix.length));
    },
    async acquireOwnerLock(ownerLockName: string): Promise<() => void> {
      const locks = requireWebLocks(locksOverride);
      let release!: () => void;
      const hold = new Promise<void>((resolve) => {
        release = resolve;
      });
      await new Promise<void>((resolveAcquired, rejectAcquired) => {
        void locks
          .request(ownerLockName, () => {
            resolveAcquired();
            return hold;
          })
          .catch(rejectAcquired);
      });
      return () => release();
    },
    watchOwnerGone(ownerLockName: string, onGone: () => void): () => void {
      const locks = requireWebLocks(locksOverride);
      const abort = new AbortController();
      void locks
        .request(ownerLockName, { signal: abort.signal }, () => {
          onGone();
        })
        .catch(() => {});
      return () => abort.abort();
    },
    async activeOwnerLock(): Promise<string | undefined> {
      const locks = requireWebLocks(locksOverride);
      const { held = [] } = await locks.query();
      return held.map(({ name }) => name ?? '').find((name) => name.startsWith(ownerPrefix));
    },
    async markBlocked(viewId: string): Promise<() => void> {
      const locks = requireWebLocks(locksOverride);
      let release!: () => void;
      const hold = new Promise<void>((resolve) => {
        release = resolve;
      });
      await new Promise<void>((resolveAcquired, rejectAcquired) => {
        void locks
          .request(`${blockedPrefix}${viewId}`, () => {
            resolveAcquired();
            return hold;
          })
          .catch(rejectAcquired);
      });
      return () => release();
    },
    async listBlocked(): Promise<string[]> {
      const locks = requireWebLocks(locksOverride);
      const { held = [] } = await locks.query();
      return held
        .map(({ name }) => name ?? '')
        .filter((name) => name.startsWith(blockedPrefix))
        .map((name) => name.slice(blockedPrefix.length));
    },
  };
}

export interface BackupBarrierOptions {
  folder: string;
  channel?: BackupChannel;
  registry?: ActiveViewRegistry;
  timeoutMs?: number;
  /**
   * Optional callback querying persisted restorable backups in the ONE editor backup store that
   * are not currently open in any live view (so a `views: []` or partial-close save preserves
   * closed dirty buffers while omitting intentionally discarded copies).
   */
  listRestorable?: (openViewIds: ReadonlySet<string>) => Promise<readonly DirtyCopySnapshot[]> | readonly DirtyCopySnapshot[];
}

/**
 * Registers a live editor view asynchronously (resolving only once registration is held).
 * - If a Suspend barrier is already active when this view opens, locks capture immediately until the
 *   owner releases or disconnects.
 * - Keeps capture locked after answering `backup-prepare` until `backup-release` OR coordinator disconnect.
 */
export async function registerEditorBackupView(
  viewId: string,
  participant: EditorBackupParticipant,
  options: Pick<BackupBarrierOptions, 'folder' | 'channel' | 'registry'>,
): Promise<() => void> {
  const channel = options.channel ?? broadcastBackupChannel(options.folder);
  const registry = options.registry ?? webActiveViewRegistry(options.folder);

  let activeRequestId: string | undefined;
  let capture: AbortController | undefined;
  let stopWatchingOwner: (() => void) | undefined;

  const unlockIfHeld = (requestId?: string) => {
    if (requestId && activeRequestId !== requestId) return;
    capture?.abort();
    capture = undefined;
    activeRequestId = undefined;
    stopWatchingOwner?.();
    stopWatchingOwner = undefined;
    participant.setCaptureLocked(false);
  };

  const watchOwner = (ownerLockName: string, requestId?: string) => {
    stopWatchingOwner?.();
    stopWatchingOwner = registry.watchOwnerGone(ownerLockName, () => {
      unlockIfHeld(requestId);
    });
  };

  const unsubscribe = channel.subscribe((message) => {
    if (message.type === 'backup-release') {
      unlockIfHeld(message.requestId);
      return;
    }
    if (message.type !== 'backup-prepare' || message.targetViewId !== viewId) return;
    capture?.abort();
    capture = new AbortController();
    const { signal } = capture;
    activeRequestId = message.requestId;
    watchOwner(message.ownerLockName, message.requestId);
    void prepareViewBackups(participant, signal).then(
      ({ backedUpIds, copies }) => {
        if (signal.aborted) return;
        // Stay locked until backup-release or owner disconnect!
        channel.post({ type: 'backup-reply', requestId: message.requestId, viewId, ok: true, backedUpIds, copies });
      },
      (error: unknown) => {
        if (signal.aborted) return;
        capture = undefined;
        activeRequestId = undefined;
        stopWatchingOwner?.();
        stopWatchingOwner = undefined;
        const reason = error instanceof Error ? error.message : String(error);
        channel.post({
          type: 'backup-reply', requestId: message.requestId, viewId, ok: false, reason,
          ...(error instanceof EditorLinkFailure && { source: 'editor-link' }),
        });
      },
    );
  });

  let unregister: () => void;
  try {
    unregister = await registry.register(viewId);
  } catch (error) {
    unsubscribe();
    throw error;
  }

  // If a barrier is already active while this new view opens, lock it immediately until owner releases/exits.
  try {
    const activeOwner = await registry.activeOwnerLock();
    if (activeOwner && !activeRequestId) {
      activeRequestId = activeOwner.slice(activeOwner.lastIndexOf(':') + 1);
      participant.setCaptureLocked(true);
      watchOwner(activeOwner, activeRequestId);
    }
  } catch (error) {
    unsubscribe();
    unregister();
    unlockIfHeld();
    throw error;
  }

  return () => {
    unsubscribe();
    unlockIfHeld();
    unregister();
  };
}

/**
 * Every view in the final registry scan must confirm its backup before `whileLocked` runs.
 * Views that register later lock themselves while the owner lock is held, without joining
 * this round of confirmations.
 */
export async function withConfirmedEditorBackups<T>(
  options: BackupBarrierOptions,
  whileLocked: (manifest: EditorBackupManifest) => Promise<T>,
): Promise<T> {
  const channel = options.channel ?? broadcastBackupChannel(options.folder);
  const registry = options.registry ?? webActiveViewRegistry(options.folder);
  const timeoutMs = options.timeoutMs ?? 15_000;
  const requestId = `backup-${crypto.randomUUID()}`;
  const ownerLockName = `${OWNER_LOCK_PREFIX}${options.folder}:${requestId}`;

  const releaseOwner = await registry.acquireOwnerLock(ownerLockName);
  const confirmed = new Map<string, EditorBackupViewState>();
  const deadline = Date.now() + timeoutMs;

  try {
    const assertNoBlockedViews = async () => {
      const blocked = await registry.listBlocked?.();
      if (blocked && blocked.length > 0) {
        throw new Error(`Editor view(s) cannot participate in backups: ${blocked.join(', ')}`);
      }
    };
    await assertNoBlockedViews();
    for (let round = 0; round < 5; round++) {
      await assertNoBlockedViews();
      const active = await registry.listActive();
      const pending = active.filter((id) => !confirmed.has(id));
      if (pending.length === 0) break;

      const remainingMs = Math.max(1, deadline - Date.now());
      const views = await prepareViewsSubset(channel, requestId, ownerLockName, pending, remainingMs);
      for (const view of views) confirmed.set(view.viewId, view);

      await assertNoBlockedViews();
      // A view may have registered while its peers were confirming.
      const afterActive = await registry.listActive();
      if (afterActive.every((id) => confirmed.has(id))) break;
      if (round === 4) {
        throw new Error('New editor views kept opening during backup barrier');
      }
    }
    await assertNoBlockedViews();

    const openViewIds = new Set(confirmed.keys());
    const restorable = options.listRestorable
      ? validateReplyCopies('restorable', await options.listRestorable(openViewIds), false)
      : undefined;
    const manifest: EditorBackupManifest = {
      barrierRequestId: requestId,
      capturedAt: Date.now(),
      views: [...confirmed.values()].sort((a, b) => a.viewId.localeCompare(b.viewId)),
      ...(restorable !== undefined ? { restorable } : {}),
    };
    return await whileLocked(manifest);
  } finally {
    try {
      channel.post({ type: 'backup-release', requestId });
    } catch (error) {
      // Owner lock release independently unlocks each registered workbench.
      console.warn('Editor backup release notification failed', error);
    } finally {
      releaseOwner();
    }
  }
}

function validateReplyCopies(viewId: string, copies: unknown, uniqueById = true): DirtyCopySnapshot[] {
  if (!Array.isArray(copies)) {
    throw new Error(`Invalid editor backup acknowledgement from ${viewId}: missing copy versions`);
  }
  const seen = new Set<string>();
  const validated: DirtyCopySnapshot[] = [];
  for (const item of copies) {
    const candidate = item as Partial<DirtyCopySnapshot> | null;
    if (
      !candidate ||
      typeof candidate !== 'object' ||
      typeof candidate.id !== 'string' ||
      candidate.id.trim().length === 0 ||
      typeof candidate.revision !== 'number' ||
      !Number.isSafeInteger(candidate.revision) ||
      candidate.revision < 0 ||
      typeof candidate.untitled !== 'boolean' ||
      (candidate.viewId !== undefined && (typeof candidate.viewId !== 'string' || candidate.viewId.trim().length === 0)) ||
      (candidate.backupKey !== undefined && (typeof candidate.backupKey !== 'string' || candidate.backupKey.trim().length === 0)) ||
      (candidate.sha256 !== undefined && (typeof candidate.sha256 !== 'string' || candidate.sha256.trim().length === 0)) ||
      (candidate.byteLength !== undefined &&
        (typeof candidate.byteLength !== 'number' || !Number.isSafeInteger(candidate.byteLength) || candidate.byteLength < 0))
    ) {
      throw new Error(`Invalid editor backup acknowledgement from ${viewId}: malformed copy entry`);
    }
    const dedupKey = uniqueById
      ? candidate.id
      : `${candidate.viewId ?? ''}\0${candidate.id}\0${candidate.backupKey ?? ''}`;
    if (seen.has(dedupKey)) {
      throw new Error(`Invalid editor backup acknowledgement from ${viewId}: duplicate copy ${candidate.id}`);
    }
    seen.add(dedupKey);
    validated.push({
      ...(candidate.viewId !== undefined ? { viewId: candidate.viewId } : {}),
      id: candidate.id,
      revision: candidate.revision,
      untitled: candidate.untitled,
      ...(candidate.backupKey !== undefined ? { backupKey: candidate.backupKey } : {}),
      ...(candidate.byteLength !== undefined ? { byteLength: candidate.byteLength } : {}),
      ...(candidate.sha256 !== undefined ? { sha256: candidate.sha256 } : {}),
    });
  }
  return validated;
}

async function prepareViewsSubset(
  channel: BackupChannel,
  requestId: string,
  ownerLockName: string,
  viewIds: string[],
  timeoutMs: number,
): Promise<EditorBackupViewState[]> {
  const expected = new Set(viewIds);
  const done = new Map<string, EditorBackupViewState>();

  return await new Promise<EditorBackupViewState[]>((resolve, reject) => {
    let settled = false;
    const finish = (error?: Error, result?: EditorBackupViewState[]) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      unsubscribe();
      if (error) reject(error);
      else resolve(result ?? []);
    };

    const timer = setTimeout(() => {
      const missing = [...expected].filter((id) => !done.has(id));
      finish(new Error(`Editor backup timed out for view(s): ${missing.join(', ')}`));
    }, timeoutMs);

    const unsubscribe = channel.subscribe((message) => {
      if (message.type !== 'backup-reply' || message.requestId !== requestId) return;
      if (!expected.has(message.viewId)) return;
      if (done.has(message.viewId)) {
        finish(new Error(`Conflicting duplicate editor backup acknowledgement from ${message.viewId}`));
        return;
      }
      if (!message.ok) {
        finish(message.source === 'editor-link'
          ? new EditorLinkFailure(message.reason)
          : new Error(`Editor backup failed in ${message.viewId}: ${message.reason ?? 'unknown error'}`));
        return;
      }
      let copies: DirtyCopySnapshot[];
      try {
        copies = validateReplyCopies(message.viewId, message.copies);
      } catch (error) {
        finish(error instanceof Error ? error : new Error(String(error)));
        return;
      }
      done.set(message.viewId, { viewId: message.viewId, requestId: message.requestId, copies });
      if (done.size === expected.size) finish(undefined, [...done.values()]);
    });

    for (const targetViewId of viewIds) {
      channel.post({ type: 'backup-prepare', requestId, targetViewId, ownerLockName });
    }
  });
}
