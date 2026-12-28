// A closing document can lose a pending Web Lock request. Record only the exact
// slots that the workbench held, so another window can finish the same cleanup.
import {
  activeBackupHistory, BackupStoreCorruptError,
  type BackupStoreScan, type CopyCleanReason, type EditorBackupStore, type VersionedBackupRecord,
} from './editor-backup-store.ts';
import { EDITOR_CLEANUP_PREFIX } from './portable-settings.ts';
import { webActiveViewRegistry } from './editor-backup-barrier.ts';

interface DraftKeys {
  viewId: string;
  id: string;
  typeId: string;
  keys: readonly string[];
}

interface Cleanup extends DraftKeys {
  reason: CopyCleanReason;
}

const prefix = (folder: string) => `${EDITOR_CLEANUP_PREFIX}${encodeURIComponent(folder)}:`;

export function rememberEditorCleanup(folder: string, cleanup: Cleanup): (() => void) | undefined {
  if (!cleanup.keys.length || typeof window === 'undefined') return;
  try {
    const storage = window.localStorage;
    const name = prefix(folder) + crypto.randomUUID();
    storage.setItem(name, JSON.stringify(cleanup));
    return () => storage.removeItem(name);
  } catch (error) {
    // Without a handoff, keep the browser's leave confirmation until OPFS acknowledges.
    console.warn('Editor cleanup handoff unavailable', error);
    const confirm = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener('beforeunload', confirm);
    return () => window.removeEventListener('beforeunload', confirm);
  }
}

export async function verifiedDrafts(store: EditorBackupStore, scope: DraftKeys, active: ReadonlySet<string>) {
  const workspace = (view: string) => view.slice(0, view.lastIndexOf(':'));
  const previous: VersionedBackupRecord[] = [];
  for (const key of scope.keys) {
    const record = (await store.readBackup(key))?.meta;
    if (record && record.id === scope.id && (record.typeId ?? '') === scope.typeId &&
        workspace(record.viewId) === workspace(scope.viewId) && !active.has(record.viewId)) {
      previous.push(record);
    }
  }
  return previous;
}

export async function cleanDraftHistory(
  store: EditorBackupStore, scan: BackupStoreScan, roots: readonly VersionedBackupRecord[], reason: CopyCleanReason,
  active?: ReadonlySet<string>,
) {
  const [scope] = roots;
  if (!scope) return;
  const byOwner = new Map<string, string[]>();
  for (const record of activeBackupHistory(scan.records, scan.discardedKeys, roots)) {
    if (active?.has(record.viewId)) continue;
    const keys = byOwner.get(record.viewId) ?? [];
    keys.push(record.backupKey);
    byOwner.set(record.viewId, keys);
  }
  for (const [owner, keys] of byOwner) {
    await store.markCopyCleaned(owner, scope.id, reason, scope.typeId ?? '', keys);
  }
}

export function parseCleanup(name: string, text: string): Cleanup {
  const pending: Partial<Cleanup> | null = JSON.parse(text);
  if (!pending || typeof pending.viewId !== 'string' || !/^workspace:[^:]+:[^:]+$/.test(pending.viewId) ||
      typeof pending.id !== 'string' || !pending.id || typeof pending.typeId !== 'string' ||
      (pending.reason !== 'save' && pending.reason !== 'discard') ||
      !Array.isArray(pending.keys) || !pending.keys.every(key => typeof key === 'string' && /^[a-f0-9]{24}_r\d+_[a-f0-9]{16}$/.test(key))) {
    throw new BackupStoreCorruptError('Invalid editor cleanup.', [name]);
  }
  return pending as Cleanup;
}

export async function finishClosedEditorCleanups(folder: string, store: EditorBackupStore, active?: ReadonlySet<string>) {
  if (typeof window === 'undefined') return;
  const storage = window.localStorage;
  for (const name of Object.keys(storage)) {
    if (!name.startsWith(prefix(folder))) continue;
    const text = storage.getItem(name);
    if (text === null) continue;
    const cleanup = parseCleanup(name, text);
    active ??= new Set(await webActiveViewRegistry(folder).listActive());
    if (active.has(cleanup.viewId)) continue;
    const roots = await verifiedDrafts(store, cleanup, active);
    if (roots.length) {
      const scan = await store.scan();
      if (scan.corrupt.length) throw new BackupStoreCorruptError('Unreadable editor backup metadata.', scan.corrupt);
      await cleanDraftHistory(store, scan, roots, cleanup.reason, active);
    }
    storage.removeItem(name);
  }
}
