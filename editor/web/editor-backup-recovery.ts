// Keep each workspace's pending editor recovery separate until its workbench accepts the drafts.

import type { WorkbenchBackupBridge } from '../overlay/src/vs/code/browser/chromeExtension/editor-backup-types.ts';
import type { EditorBackupManifest } from './editor-backup-barrier.ts';
import { finishClosedEditorCleanups } from './editor-backup-cleanup.ts';
import {
  BackupStoreCorruptError, opfsBackupDir, readOpfsFile, removeOpfsEntry, sha256Hex, withBackupStoreLock, writeOpfsAtomic,
  type EditorBackupStore, type VersionedBackupRecord,
} from './editor-backup-store.ts';
import { restoreEditorBackupsForManifest } from './vscode-backup-participant.ts';

const PENDING_FILE_PREFIX = 'pending-recovery.';
const encoder = new TextEncoder();

export class BackupRecoveryConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BackupRecoveryConflictError';
  }
}

export interface PendingEditorBackupRecovery {
  recoveryId: string;
  /** Required workspace ID (e.g. `environment-shop`) scoping this pending recovery to one project. */
  workspaceId: string;
  manifest: EditorBackupManifest;
  viewId?: string;
  requestedAt: number;
}

export interface PendingEditorRecoveryStore {
  schedule(recovery: PendingEditorBackupRecovery): Promise<void>;
  read(workspaceId: string): Promise<PendingEditorBackupRecovery | undefined>;
  clearIfMatches(workspaceId: string, recoveryId: string): Promise<boolean>;
}

export interface RecoveryWorkspaceLock {
  withExclusive<T>(workspaceId: string, task: () => Promise<T>): Promise<T>;
}

export type StartupEditorRecoveryOutcome =
  | { status: 'none'; workspaceId: string; restoredCount: 0 }
  | { status: 'skipped'; restoredCount: 0; reason: 'missing-workspace' }
  | { status: 'restored'; recoveryId: string; workspaceId: string; restoredCount: number; restored: VersionedBackupRecord[] }
  | { status: 'refused'; recoveryId?: string; workspaceId: string; restoredCount: 0; error: string };

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isValidPendingRecovery(value: unknown): value is PendingEditorBackupRecovery {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Partial<PendingEditorBackupRecovery>;
  return (
    isNonEmptyString(candidate.recoveryId) &&
    isNonEmptyString(candidate.workspaceId) &&
    (candidate.viewId === undefined || isNonEmptyString(candidate.viewId)) &&
    typeof candidate.requestedAt === 'number' &&
    Number.isFinite(candidate.requestedAt) &&
    Boolean(candidate.manifest) &&
    typeof candidate.manifest === 'object' &&
    Array.isArray(candidate.manifest?.views)
  );
}

// A closed workspace can stay pending across checkpoints. Compare the grouped copies,
// keeping the original recovery ID so an opening workbench can still acknowledge it.
function samePendingDrafts(previous: PendingEditorBackupRecovery, next: PendingEditorBackupRecovery): boolean {
  if (previous.viewId !== next.viewId || previous.manifest.views.length || next.manifest.views.length) return false;
  const before = previous.manifest.restorable;
  const after = next.manifest.restorable;
  if (!Array.isArray(before) || !Array.isArray(after) || !before.length || before.length !== after.length) return false;
  const drafts = new Map(before.map(copy => [copy?.backupKey, copy]));
  return after.every(copy => {
    if (!isNonEmptyString(copy?.backupKey)) return false;
    const original = drafts.get(copy.backupKey);
    return original !== undefined && drafts.delete(copy.backupKey) &&
      original.viewId === copy.viewId && original.id === copy.id && original.revision === copy.revision &&
      original.untitled === copy.untitled && original.byteLength === copy.byteLength && original.sha256 === copy.sha256;
  });
}

async function workspaceHashFor(workspaceId: string): Promise<string> {
  if (!isNonEmptyString(workspaceId)) {
    throw new RangeError('Workspace ID is required for editor backup recovery');
  }
  return (await sha256Hex(encoder.encode(workspaceId))).slice(0, 24);
}

async function pendingFileNameFor(workspaceId: string): Promise<string> {
  return `${PENDING_FILE_PREFIX}${await workspaceHashFor(workspaceId)}.json`;
}

export function webRecoveryWorkspaceLock(folder: string): RecoveryWorkspaceLock {
  return {
    async withExclusive<T>(workspaceId: string, task: () => Promise<T>): Promise<T> {
      const hash = await workspaceHashFor(workspaceId);
      if (typeof navigator !== 'undefined' && navigator.locks?.request) {
        return await navigator.locks.request(`cauldron-editor-recovery:${folder}:${hash}`, () => task());
      }
      return await task();
    },
  };
}

/**
 * Per-workspace OPFS-backed pending recovery store inside `cauldron-editor-backups.<folder>/`.
 * Each workspace writes to its own `pending-recovery.<workspaceHash>.json` file so one project
 * never replaces another project's unresolved recovery.
 */
export function opfsPendingEditorRecoveryStore(folder: string): PendingEditorRecoveryStore {
  return {
    async schedule(recovery) {
      if (!isValidPendingRecovery(recovery)) {
        throw new RangeError('Invalid pending editor backup recovery record');
      }
      const fileName = await pendingFileNameFor(recovery.workspaceId);
      await withBackupStoreLock(folder, async () => {
        const dir = (await opfsBackupDir(folder, true))!;
        const existingFile = await readOpfsFile(dir, fileName);
        if (existingFile) {
          let parsed: unknown;
          try {
            parsed = JSON.parse(await existingFile.text());
          } catch {
            throw new BackupStoreCorruptError(`Unreadable pending recovery metadata: ${fileName}`, [fileName]);
          }
          if (!isValidPendingRecovery(parsed) || parsed.workspaceId !== recovery.workspaceId) {
            throw new BackupStoreCorruptError(`Malformed pending recovery metadata: ${fileName}`, [fileName]);
          }
          if (parsed.recoveryId !== recovery.recoveryId && !samePendingDrafts(parsed, recovery)) {
            throw new BackupRecoveryConflictError(
              `Workspace ${recovery.workspaceId} already has unresolved pending recovery ${parsed.recoveryId}`,
            );
          }
          return;
        }
        await writeOpfsAtomic(dir, fileName, JSON.stringify(recovery));
      });
    },
    async read(workspaceId) {
      if (!isNonEmptyString(workspaceId)) return undefined;
      const fileName = await pendingFileNameFor(workspaceId);
      return await withBackupStoreLock(folder, async () => {
        const dir = await opfsBackupDir(folder, false);
        if (!dir) return undefined;
        const file = await readOpfsFile(dir, fileName);
        if (!file) return undefined;
        let parsed: unknown;
        try {
          parsed = JSON.parse(await file.text());
        } catch {
          throw new BackupStoreCorruptError(`Unreadable pending recovery metadata: ${fileName}`, [fileName]);
        }
        if (!isValidPendingRecovery(parsed) || parsed.workspaceId !== workspaceId) {
          throw new BackupStoreCorruptError(`Malformed pending recovery metadata: ${fileName}`, [fileName]);
        }
        return parsed;
      });
    },
    async clearIfMatches(workspaceId, recoveryId) {
      if (!isNonEmptyString(workspaceId) || !isNonEmptyString(recoveryId)) return false;
      const fileName = await pendingFileNameFor(workspaceId);
      return await withBackupStoreLock(folder, async () => {
        const dir = await opfsBackupDir(folder, false);
        if (!dir) return false;
        const file = await readOpfsFile(dir, fileName);
        if (!file) return false;
        let parsed: unknown;
        try {
          parsed = JSON.parse(await file.text());
        } catch {
          throw new BackupStoreCorruptError(`Unreadable pending recovery metadata: ${fileName}`, [fileName]);
        }
        if (!isValidPendingRecovery(parsed) || parsed.workspaceId !== workspaceId || parsed.recoveryId !== recoveryId) {
          return false;
        }
        await removeOpfsEntry(dir, fileName);
        return true;
      });
    },
  };
}

/**
 * Single startup recovery owner for one project workspace.
 * - Absent workspaceId skips without touching any workspace's pending recovery.
 * - Serializes competing opens of the same workspace behind an exclusive per-workspace lock.
 * - Retains all originals and leaves the pending recovery record intact on any refusal, returning
 *   the structured refusal directly to the UI owner via return value and `onOutcome`.
 */
export async function runPendingEditorStartupRecovery(options: {
  folder: string;
  workspaceId?: string;
  bridge: WorkbenchBackupBridge;
  store: EditorBackupStore;
  recoveryStore?: PendingEditorRecoveryStore;
  workspaceLock?: RecoveryWorkspaceLock;
  onOutcome?(outcome: StartupEditorRecoveryOutcome): void;
}): Promise<StartupEditorRecoveryOutcome> {
  const report = (outcome: StartupEditorRecoveryOutcome): StartupEditorRecoveryOutcome => {
    options.onOutcome?.(outcome);
    return outcome;
  };

  if (!isNonEmptyString(options.workspaceId)) {
    return report({ status: 'skipped', restoredCount: 0, reason: 'missing-workspace' });
  }
  const workspaceId = options.workspaceId;
  const recoveryStore = options.recoveryStore ?? opfsPendingEditorRecoveryStore(options.folder);
  const workspaceLock = options.workspaceLock ?? webRecoveryWorkspaceLock(options.folder);

  return await workspaceLock.withExclusive(workspaceId, async () => {
    let pending: PendingEditorBackupRecovery | undefined;
    try {
      pending = await recoveryStore.read(workspaceId);
    } catch (error) {
      return report({
        status: 'refused',
        workspaceId,
        restoredCount: 0,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    if (!pending) {
      return report({ status: 'none', workspaceId, restoredCount: 0 });
    }
    try {
      // A native conflict may have been saved or discarded since scheduling.
      await finishClosedEditorCleanups(options.folder, options.store);
      const restored = await restoreEditorBackupsForManifest(
        options.bridge,
        options.store,
        pending.manifest,
        pending.viewId,
      );
      if (!(await recoveryStore.clearIfMatches(workspaceId, pending.recoveryId))) {
        throw new BackupRecoveryConflictError('Pending editor recovery changed.');
      }
      if (restored.length === 0) return report({ status: 'none', workspaceId, restoredCount: 0 });
      return report({
        status: 'restored',
        recoveryId: pending.recoveryId,
        workspaceId,
        restoredCount: restored.length,
        restored,
      });
    } catch (error) {
      return report({
        status: 'refused',
        recoveryId: pending.recoveryId,
        workspaceId,
        restoredCount: 0,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  });
}
