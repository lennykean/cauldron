// Reopening a buffer can reset its revision. A lower revision may still be a newer draft.

import type { DirtyCopySnapshot, EditorBackupManifest } from './editor-backup-barrier.ts';

export class BackupStoreCorruptError extends Error {
  readonly corruptEntries: readonly string[];

  constructor(message: string, corruptEntries: readonly string[]) {
    super(message);
    this.name = 'BackupStoreCorruptError';
    this.corruptEntries = [...corruptEntries];
  }
}

export interface VersionedBackupInput {
  viewId: string;
  id: string;
  revision: number;
  untitled: boolean;
  content: string | Uint8Array;
  typeId?: string;
  meta?: Record<string, unknown>;
  /** Slots this draft continues after a recovery or a previous checkpoint. */
  replaces?: string[];
}

export interface VersionedBackupRecord {
  viewId: string;
  id: string;
  revision: number;
  untitled: boolean;
  backupKey: string;
  byteLength: number;
  sha256: string;
  capturedAt: number;
  typeId?: string;
  meta?: Record<string, unknown>;
  /** Slots this draft continues after a recovery or a previous checkpoint. */
  replaces?: string[];
}

export interface StoredBackupPayload {
  meta: VersionedBackupRecord;
  bytes: Uint8Array;
  text: string;
}

export type CopyCleanReason = 'save' | 'discard';

export interface CleanRecord {
  viewId: string;
  id: string;
  typeId?: string;
  reason: CopyCleanReason;
  cleanedAt: number;
  cleanedBackupKeys: string[];
}

export interface BackupStoreScan {
  records: VersionedBackupRecord[];
  corrupt: string[];
  discardedKeys: Set<string>;
  cleanRecords?: CleanRecord[];
}

export interface EditorBackupStore {
  /** Writes an immutable content-addressed slot; never rewrites an already-committed `.bin`. */
  writeBackup(input: VersionedBackupInput): Promise<VersionedBackupRecord>;
  /** Reads and verifies (`byteLength` + `sha256`) a stored backup slot by its immutable `backupKey`. */
  readBackup(backupKey: string): Promise<StoredBackupPayload | undefined>;
  /** Lists all stored backup records currently present in this store (throws on corrupt metadata). */
  listAll(): Promise<VersionedBackupRecord[]>;
  /** Scans all records and reports any corrupt metadata entries explicitly without discarding them. */
  scan(): Promise<BackupStoreScan>;
  /**
   * Lists persisted active (non-discarded) restorable backups belonging to CLOSED views
   * (views NOT in `openViewIds`). Preserves all ambiguous active drafts for closed views.
   */
  listRestorable(openViewIds?: ReadonlySet<string>): Promise<DirtyCopySnapshot[]>;
  /**
   * Marks persisted backups for `(viewId, id, typeId?)` as cleaned via either a normal `'save'` or
   * an explicit `'discard'` so they are omitted from `listRestorable` and `listRecoverableNewerThan`,
   * while keeping `.bin` bytes intact and recording the exact reason.
   * When `onlyBackupKeys` is provided, ONLY those specific keys are marked cleaned so a delayed
   * cleanup can never discard a newer revision written after the clean event.
   */
  markCopyCleaned(
    viewId: string,
    id: string,
    reason: CopyCleanReason,
    typeId?: string,
    onlyBackupKeys?: readonly string[],
  ): Promise<void>;
  /** Convenience wrapper for explicit discard (`markCopyCleaned(viewId, id, 'discard', typeId)`). */
  discardCopy(viewId: string, id: string, typeId?: string, onlyBackupKeys?: readonly string[]): Promise<void>;
  /**
   * Lists active (non-discarded) stored backup records not already committed in `committed.views`
   * or `committed.restorable`. Never drops an uncommitted draft on reset revisions or ambiguous times.
   */
  listRecoverableNewerThan(committed?: EditorBackupManifest): Promise<VersionedBackupRecord[]>;
}

interface DiscardRecord {
  viewId: string;
  id: string;
  typeId?: string;
  reason?: CopyCleanReason;
  discardedAt: number;
  discardedBackupKeys: string[];
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function toBackupBytes(content: string | Uint8Array): Uint8Array {
  return typeof content === 'string' ? encoder.encode(content) : new Uint8Array(content);
}

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const digest = await crypto.subtle.digest('SHA-256', copy.buffer);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

async function scopeHashFor(viewId: string, id: string, typeId = ''): Promise<string> {
  if (!viewId || !id) {
    throw new RangeError(`Invalid backup scope identity: (${viewId}, ${id})`);
  }
  const raw = typeId ? `${viewId}\0${id}\0${typeId}` : `${viewId}\0${id}`;
  return (await sha256Hex(encoder.encode(raw))).slice(0, 24);
}

/** Deterministic immutable content-addressed slot key scoped by `(viewId, id, typeId, revision, sha256)`. */
export async function backupSlotKey(
  viewId: string,
  id: string,
  revision: number,
  sha256: string,
  typeId = '',
): Promise<string> {
  if (!viewId || !id || !Number.isInteger(revision) || revision < 0 || !/^[0-9a-f]{16,}$/i.test(sha256)) {
    throw new RangeError(`Invalid backup slot identity: (${viewId}, ${id}, ${revision})`);
  }
  const scopeHash = await scopeHashFor(viewId, id, typeId);
  return `${scopeHash}_r${revision}_${sha256.toLowerCase().slice(0, 16)}`;
}

function isValidRecord(value: unknown): value is VersionedBackupRecord {
  if (!value || typeof value !== 'object') return false;
  const r = value as Partial<VersionedBackupRecord>;
  return (
    typeof r.viewId === 'string' &&
    r.viewId.length > 0 &&
    typeof r.id === 'string' &&
    r.id.length > 0 &&
    typeof r.revision === 'number' &&
    Number.isSafeInteger(r.revision) &&
    r.revision >= 0 &&
    typeof r.untitled === 'boolean' &&
    typeof r.backupKey === 'string' &&
    r.backupKey.length > 0 &&
    typeof r.byteLength === 'number' &&
    Number.isSafeInteger(r.byteLength) &&
    r.byteLength >= 0 &&
    typeof r.sha256 === 'string' &&
    /^[0-9a-f]{64}$/i.test(r.sha256) &&
    typeof r.capturedAt === 'number' &&
    Number.isFinite(r.capturedAt) &&
    (r.replaces === undefined || (Array.isArray(r.replaces) && r.replaces.every(key => typeof key === 'string' && key !== r.backupKey)))
  );
}

function isValidDiscardRecord(value: unknown): value is DiscardRecord {
  if (!value || typeof value !== 'object') return false;
  const d = value as Partial<DiscardRecord>;
  return (
    typeof d.viewId === 'string' &&
    d.viewId.length > 0 &&
    typeof d.id === 'string' &&
    d.id.length > 0 &&
    typeof d.discardedAt === 'number' &&
    Number.isFinite(d.discardedAt) &&
    Array.isArray(d.discardedBackupKeys) &&
    d.discardedBackupKeys.every((key) => typeof key === 'string' && key.length > 0)
  );
}

function sortRecords(records: VersionedBackupRecord[]): VersionedBackupRecord[] {
  return records.sort(
    (a, b) =>
      a.viewId.localeCompare(b.viewId) ||
      a.id.localeCompare(b.id) ||
      a.revision - b.revision ||
      a.backupKey.localeCompare(b.backupKey),
  );
}

function toRestorableSnapshot(record: VersionedBackupRecord): DirtyCopySnapshot {
  return {
    viewId: record.viewId,
    id: record.id,
    revision: record.revision,
    untitled: record.untitled,
    backupKey: record.backupKey,
    byteLength: record.byteLength,
    sha256: record.sha256,
  };
}

/** Oldest first, so an interrupted save or discard cannot expose an earlier version. */
export function activeBackupHistory(
  records: readonly VersionedBackupRecord[],
  discarded: ReadonlySet<string>,
  roots: readonly VersionedBackupRecord[] = records,
): VersionedBackupRecord[] {
  const bySlot = new Map(records.map(record => [record.backupKey, record]));
  const workspace = (view: string) => view.slice(0, view.lastIndexOf(':') + 1);
  const path = new Set<string>();
  const history = new Map<string, VersionedBackupRecord>();
  const stack = roots.map(record => record.backupKey);
  while (stack.length) {
    const key = stack.pop()!;
    // A slot can be reused after a save. An old, discarded successor has no claim on it.
    if (discarded.has(key) || history.has(key)) continue;
    const record = bySlot.get(key);
    if (!record) throw new BackupStoreCorruptError('Missing backup record.', [key]);
    if (path.delete(key)) {
      history.set(key, record);
      continue;
    }
    path.add(key);
    stack.push(key);
    for (const previous of record.replaces ?? []) {
      const prior = bySlot.get(previous);
      if (!prior || path.has(previous) || (prior.viewId === record.viewId && prior.revision >= record.revision) ||
          workspace(prior.viewId) !== workspace(record.viewId) ||
          prior.id !== record.id || (prior.typeId ?? '') !== (record.typeId ?? '') || prior.untitled !== record.untitled) {
        throw new BackupStoreCorruptError('Invalid backup replacement.', [key]);
      }
      stack.push(previous);
    }
  }
  return [...history.values()];
}

/**
 * Selects active (non-discarded) restorable snapshots for closed views.
 * Never drops an ambiguous competing draft using `Date.now()` or digest ordering: if a closed view
 * holds multiple active distinct slots (e.g. committed r8 plus reopened r1 after a failed save),
 * BOTH are preserved.
 */
export function selectRestorableCopies(
  allRecords: readonly VersionedBackupRecord[],
  openViewIds: ReadonlySet<string> = new Set(),
  discardedKeys: ReadonlySet<string> = new Set(),
): DirtyCopySnapshot[] {
  const active = activeBackupHistory(allRecords, discardedKeys);
  const replaced = new Set(active.flatMap(record => record.replaces ?? []));
  const closed = active.filter(record => !openViewIds.has(record.viewId) && !replaced.has(record.backupKey));
  return sortRecords(closed).map(toRestorableSnapshot);
}

/**
 * Lists active (non-discarded) records not already committed in `committed.views` or
 * `committed.restorable`. Never drops an uncommitted draft just because its revision reset below
 * a previously committed revision (e.g. r8 committed -> reopen r1 with new bytes).
 */
export function filterRecoverableNewerThan(
  allRecords: readonly VersionedBackupRecord[],
  committed?: EditorBackupManifest,
  discardedKeys: ReadonlySet<string> = new Set(),
): VersionedBackupRecord[] {
  const committedKeys = new Set<string>();
  const committedWithoutKey = new Set<string>();

  if (committed) {
    for (const view of committed.views) {
      for (const copy of view.copies) {
        if (copy.backupKey) committedKeys.add(copy.backupKey);
        else committedWithoutKey.add(`${view.viewId}\0${copy.id}\0${copy.revision}`);
      }
    }
    for (const copy of committed.restorable ?? []) {
      if (copy.backupKey) committedKeys.add(copy.backupKey);
      else if (copy.viewId) committedWithoutKey.add(`${copy.viewId}\0${copy.id}\0${copy.revision}`);
    }
  }

  const recoverable = new Map<string, VersionedBackupRecord>();
  for (const record of allRecords) {
    if (discardedKeys.has(record.backupKey)) continue;
    if (committedKeys.has(record.backupKey)) continue;
    if (committedWithoutKey.has(`${record.viewId}\0${record.id}\0${record.revision}`)) continue;
    recoverable.set(record.backupKey, record);
  }
  return sortRecords([...recoverable.values()]);
}

/**
 * Verifies that a manifest entry's declared identity and integrity fields match the verified
 * `StoredBackupPayload` loaded from `EditorBackupStore.readBackup(...)`.
 */
export function assertManifestCopyMatchesPayload(
  copy: DirtyCopySnapshot,
  expectedViewId: string | undefined,
  payload: StoredBackupPayload,
): void {
  const meta = payload.meta;
  if (!copy.backupKey || meta.backupKey !== copy.backupKey) {
    throw new BackupStoreCorruptError(
      `Manifest backupKey mismatch for ${copy.id} (${meta.backupKey} !== ${copy.backupKey ?? 'missing'})`,
      [`${copy.backupKey ?? 'unknown'}.meta.json`],
    );
  }
  if (meta.id !== copy.id) {
    throw new BackupStoreCorruptError(
      `Manifest entry ${copy.id} points to backup slot for different file ${meta.id}`,
      [`${copy.backupKey}.meta.json`],
    );
  }
  if (!expectedViewId || meta.viewId !== expectedViewId) {
    throw new BackupStoreCorruptError(
      `Manifest entry ${copy.id} owning view mismatch (${meta.viewId} !== ${expectedViewId ?? 'missing'})`,
      [`${copy.backupKey}.meta.json`],
    );
  }
  if (meta.revision !== copy.revision) {
    throw new BackupStoreCorruptError(
      `Manifest entry ${copy.id} revision mismatch (${meta.revision} !== ${copy.revision})`,
      [`${copy.backupKey}.meta.json`],
    );
  }
  if (meta.untitled !== copy.untitled) {
    throw new BackupStoreCorruptError(
      `Manifest entry ${copy.id} untitled mismatch (${meta.untitled} !== ${copy.untitled})`,
      [`${copy.backupKey}.meta.json`],
    );
  }
  if (
    copy.byteLength !== undefined &&
    (meta.byteLength !== copy.byteLength || payload.bytes.byteLength !== copy.byteLength)
  ) {
    throw new BackupStoreCorruptError(
      `Manifest entry ${copy.id} byteLength mismatch (${meta.byteLength} !== ${copy.byteLength})`,
      [`${copy.backupKey}.bin`],
    );
  }
  if (copy.sha256 !== undefined && meta.sha256.toLowerCase() !== copy.sha256.toLowerCase()) {
    throw new BackupStoreCorruptError(
      `Manifest entry ${copy.id} sha256 mismatch (${meta.sha256} !== ${copy.sha256})`,
      [`${copy.backupKey}.bin`],
    );
  }
}

export async function verifyBackupPayload(
  meta: VersionedBackupRecord,
  bytes: Uint8Array,
): Promise<StoredBackupPayload> {
  if (bytes.byteLength !== meta.byteLength) {
    throw new BackupStoreCorruptError(
      `Backup ${meta.backupKey} byte length mismatch (${bytes.byteLength} !== ${meta.byteLength})`,
      [`${meta.backupKey}.bin`],
    );
  }
  const actualHash = await sha256Hex(bytes);
  if (actualHash !== meta.sha256) {
    throw new BackupStoreCorruptError(`Backup ${meta.backupKey} checksum mismatch`, [`${meta.backupKey}.bin`]);
  }
  const expectedKey = await backupSlotKey(meta.viewId, meta.id, meta.revision, actualHash, meta.typeId ?? '');
  if (expectedKey !== meta.backupKey) {
    throw new BackupStoreCorruptError(
      `Backup ${meta.backupKey} metadata does not match immutable slot identity`,
      [`${meta.backupKey}.meta.json`],
    );
  }
  return { meta: { ...meta }, bytes: new Uint8Array(bytes), text: decoder.decode(bytes) };
}

const OPFS_DIR_PREFIX = 'cauldron-editor-backups.';

export async function opfsBackupDir(folder: string, create: boolean): Promise<FileSystemDirectoryHandle | undefined> {
  if (typeof navigator === 'undefined' || !navigator.storage?.getDirectory) {
    throw new Error('OPFS is unavailable');
  }
  const root = await navigator.storage.getDirectory();
  try {
    return await root.getDirectoryHandle(`${OPFS_DIR_PREFIX}${encodeURIComponent(folder)}`, { create });
  } catch (error) {
    if (!create && error instanceof DOMException && error.name === 'NotFoundError') return undefined;
    throw error;
  }
}

export async function readOpfsFile(dir: FileSystemDirectoryHandle, name: string): Promise<File | undefined> {
  try {
    const handle = await dir.getFileHandle(name);
    return await handle.getFile();
  } catch (error) {
    if (error instanceof DOMException && error.name === 'NotFoundError') return undefined;
    throw error;
  }
}

export async function removeOpfsEntry(dir: FileSystemDirectoryHandle, name: string): Promise<void> {
  try {
    await dir.removeEntry(name);
  } catch (error) {
    if (error instanceof DOMException && error.name === 'NotFoundError') return;
    throw error;
  }
}

// OPFS exposes an empty file on create. The store lock lets us reuse one unpublished
// name even after a tab closes between writing and moving the file.
export async function writeOpfsAtomic(dir: FileSystemDirectoryHandle, name: string, data: Uint8Array | string): Promise<void> {
  const temporary = navigator.locks ? 'writing.tmp' : `${crypto.randomUUID()}.tmp`;
  const file = await dir.getFileHandle(temporary, { create: true }) as FileSystemFileHandle & {
    move(folder: FileSystemDirectoryHandle, name: string): Promise<void>;
  };
  let writable: FileSystemWritableFileStream | undefined;
  try {
    writable = await file.createWritable();
    await writable.write(typeof data === 'string' ? data : new Uint8Array(data).buffer);
    await writable.close();
    writable = undefined;
    await file.move(dir, name);
  } catch (error) {
    await writable?.abort().catch(() => {});
    await removeOpfsEntry(dir, temporary).catch(cause => console.warn('Editor backup cleanup failed.', cause));
    throw error;
  }
}

async function clearDiscardedKey(
  dir: FileSystemDirectoryHandle,
  viewId: string,
  id: string,
  backupKey: string,
  typeId = '',
  onReuse?: () => Promise<void>,
): Promise<void> {
  const discardName = `${await scopeHashFor(viewId, id, typeId)}.discard.json`;
  const existingFile = await readOpfsFile(dir, discardName);
  if (!existingFile) return;
  let parsed: unknown;
  try {
    parsed = JSON.parse(await existingFile.text());
  } catch {
    throw new BackupStoreCorruptError(`Unreadable backup discard metadata: ${discardName}`, [discardName]);
  }
  if (!isValidDiscardRecord(parsed)) {
    throw new BackupStoreCorruptError(`Malformed backup discard metadata: ${discardName}`, [discardName]);
  }
  const remaining = parsed.discardedBackupKeys.filter((key) => key !== backupKey);
  if (remaining.length === parsed.discardedBackupKeys.length) return;
  await onReuse?.();
  if (remaining.length === 0) {
    await removeOpfsEntry(dir, discardName);
  } else {
    const updated: DiscardRecord = { ...parsed, discardedBackupKeys: remaining };
    await writeOpfsAtomic(dir, discardName, JSON.stringify(updated));
  }
}

export async function withBackupStoreLock<T>(folder: string, task: () => Promise<T>): Promise<T> {
  if (typeof navigator !== 'undefined' && navigator.locks?.request) {
    return await navigator.locks.request(`cauldron-editor-backup-store:${folder}`, () => task());
  }
  return await task();
}

/** Browser OPFS-backed immutable content-addressed versioned backup store (`cauldron-editor-backups.<folder>/`). */
export function opfsEditorBackupStore(folder: string): EditorBackupStore {
  const store: EditorBackupStore = {
    async writeBackup(input) {
      return await withBackupStoreLock(folder, async () => {
        const bytes = toBackupBytes(input.content);
        const sha256 = await sha256Hex(bytes);
        const typeId = input.typeId ?? '';
        const backupKey = await backupSlotKey(input.viewId, input.id, input.revision, sha256, typeId);
        const dir = (await opfsBackupDir(folder, true))!;
        const binName = `${backupKey}.bin`;
        const metaName = `${backupKey}.meta.json`;

        const existingBinFile = await readOpfsFile(dir, binName);
        const existingMetaFile = await readOpfsFile(dir, metaName);

        if (existingBinFile) {
          const existingBytes = new Uint8Array(await existingBinFile.arrayBuffer());
          const existingMatches =
            existingBytes.byteLength === bytes.byteLength && (await sha256Hex(existingBytes)) === sha256;

          if (existingMatches) {
            if (existingMetaFile) {
              let parsed: unknown;
              try {
                parsed = JSON.parse(await existingMetaFile.text());
              } catch {
                throw new BackupStoreCorruptError(`Unreadable backup metadata: ${metaName}`, [metaName]);
              }
              if (
                !isValidRecord(parsed) ||
                parsed.backupKey !== backupKey ||
                parsed.sha256 !== sha256 ||
                parsed.byteLength !== bytes.byteLength ||
                parsed.viewId !== input.viewId ||
                parsed.id !== input.id ||
                parsed.revision !== input.revision
              ) {
                throw new BackupStoreCorruptError(`Malformed backup metadata: ${metaName}`, [metaName]);
              }
              // Reopening a file can reuse both revision and bytes. Update only the
              // replacement links, before exposing this slot as active again.
              const existing = parsed;
              await clearDiscardedKey(dir, input.viewId, input.id, backupKey, typeId, async () => {
                if (!existing.replaces?.length && !input.replaces?.length) return;
                existing.replaces = input.replaces?.length ? input.replaces : undefined;
                await writeOpfsAtomic(dir, metaName, JSON.stringify(existing));
              });
              return existing;
            }
            const meta: VersionedBackupRecord = {
              viewId: input.viewId,
              id: input.id,
              revision: input.revision,
              untitled: input.untitled,
              backupKey,
              byteLength: bytes.byteLength,
              sha256,
              capturedAt: Date.now(),
              ...(input.typeId !== undefined ? { typeId: input.typeId } : {}),
              ...(input.meta !== undefined ? { meta: input.meta } : {}),
              ...(input.replaces?.length ? { replaces: input.replaces } : {}),
            };
            await writeOpfsAtomic(dir, metaName, JSON.stringify(meta));
            await clearDiscardedKey(dir, input.viewId, input.id, backupKey, typeId);
            return meta;
          }

          if (existingMetaFile) {
            throw new BackupStoreCorruptError(`Committed backup ${backupKey} payload does not match checksum`, [
              binName,
            ]);
          }
        }

        const meta: VersionedBackupRecord = {
          viewId: input.viewId,
          id: input.id,
          revision: input.revision,
          untitled: input.untitled,
          backupKey,
          byteLength: bytes.byteLength,
          sha256,
          capturedAt: Date.now(),
          ...(input.typeId !== undefined ? { typeId: input.typeId } : {}),
          ...(input.meta !== undefined ? { meta: input.meta } : {}),
          ...(input.replaces?.length ? { replaces: input.replaces } : {}),
        };
        await writeOpfsAtomic(dir, binName, bytes);
        await writeOpfsAtomic(dir, metaName, JSON.stringify(meta));
        await clearDiscardedKey(dir, input.viewId, input.id, backupKey, typeId);
        return meta;
      });
    },
    async readBackup(backupKey) {
      const dir = await opfsBackupDir(folder, false);
      if (!dir) return undefined;
      const metaName = `${backupKey}.meta.json`;
      const binName = `${backupKey}.bin`;
      const metaFile = await readOpfsFile(dir, metaName);
      const binFile = await readOpfsFile(dir, binName);
      if (!metaFile && !binFile) return undefined;
      if (!metaFile) throw new BackupStoreCorruptError(`Missing backup metadata: ${metaName}`, [metaName]);
      if (!binFile) throw new BackupStoreCorruptError(`Missing backup payload: ${binName}`, [binName]);
      let parsed: unknown;
      try {
        parsed = JSON.parse(await metaFile.text());
      } catch {
        throw new BackupStoreCorruptError(`Unreadable backup metadata: ${metaName}`, [metaName]);
      }
      if (!isValidRecord(parsed) || parsed.backupKey !== backupKey) {
        throw new BackupStoreCorruptError(`Malformed backup metadata: ${metaName}`, [metaName]);
      }
      const bytes = new Uint8Array(await binFile.arrayBuffer());
      return await verifyBackupPayload(parsed, bytes);
    },
    async scan() {
      const dir = await opfsBackupDir(folder, false);
      if (!dir) return { records: [], corrupt: [], discardedKeys: new Set(), cleanRecords: [] };
      const records: VersionedBackupRecord[] = [];
      const corrupt: string[] = [];
      const discardedKeys = new Set<string>();
      const cleanRecords: CleanRecord[] = [];
      const entries = (dir as FileSystemDirectoryHandle & { values(): AsyncIterable<FileSystemHandle> }).values();
      for await (const handle of entries) {
        if (handle.kind !== 'file') continue;
        if (handle.name.endsWith('.meta.json')) {
          try {
            const parsed: unknown = JSON.parse(await (await (handle as FileSystemFileHandle).getFile()).text());
            if (!isValidRecord(parsed)) corrupt.push(handle.name);
            else records.push(parsed);
          } catch {
            corrupt.push(handle.name);
          }
        } else if (handle.name.endsWith('.discard.json')) {
          try {
            const parsed: unknown = JSON.parse(await (await (handle as FileSystemFileHandle).getFile()).text());
            if (!isValidDiscardRecord(parsed)) corrupt.push(handle.name);
            else {
              for (const key of parsed.discardedBackupKeys) discardedKeys.add(key);
              cleanRecords.push({
                viewId: parsed.viewId,
                id: parsed.id,
                ...(parsed.typeId !== undefined ? { typeId: parsed.typeId } : {}),
                reason: parsed.reason === 'save' ? 'save' : 'discard',
                cleanedAt: parsed.discardedAt,
                cleanedBackupKeys: [...parsed.discardedBackupKeys],
              });
            }
          } catch {
            corrupt.push(handle.name);
          }
        }
      }
      return { records, corrupt, discardedKeys, cleanRecords };
    },
    async listAll() {
      const { records, corrupt } = await store.scan();
      if (corrupt.length > 0) {
        throw new BackupStoreCorruptError(`Unreadable editor backup metadata: ${corrupt.join(', ')}`, corrupt);
      }
      return records;
    },
    async listRestorable(openViewIds = new Set()) {
      const { records, corrupt, discardedKeys } = await store.scan();
      if (corrupt.length > 0) {
        throw new BackupStoreCorruptError(`Unreadable editor backup metadata: ${corrupt.join(', ')}`, corrupt);
      }
      return selectRestorableCopies(records, openViewIds, discardedKeys);
    },
    async markCopyCleaned(viewId, id, reason, typeId, onlyBackupKeys) {
      await withBackupStoreLock(folder, async () => {
        const dir = await opfsBackupDir(folder, false);
        if (!dir) return;
        const { records, corrupt } = await store.scan();
        if (corrupt.length > 0) {
          throw new BackupStoreCorruptError(`Unreadable editor backup metadata: ${corrupt.join(', ')}`, corrupt);
        }
        const allowed = onlyBackupKeys ? new Set(onlyBackupKeys) : undefined;
        const targetTypeId = typeId ?? '';
        const matchingKeys = records
          .filter(
            (r) =>
              r.viewId === viewId &&
              r.id === id &&
              (r.typeId ?? '') === targetTypeId &&
              (!allowed || allowed.has(r.backupKey)),
          )
          .map((r) => r.backupKey);
        if (matchingKeys.length === 0) return;

        const discardName = `${await scopeHashFor(viewId, id, targetTypeId)}.discard.json`;
        const existingFile = await readOpfsFile(dir, discardName);
        const keys = new Set<string>(matchingKeys);
        if (existingFile) {
          let parsed: unknown;
          try {
            parsed = JSON.parse(await existingFile.text());
          } catch {
            throw new BackupStoreCorruptError(`Unreadable backup discard metadata: ${discardName}`, [discardName]);
          }
          if (!isValidDiscardRecord(parsed)) {
            throw new BackupStoreCorruptError(`Malformed backup discard metadata: ${discardName}`, [discardName]);
          }
          for (const k of parsed.discardedBackupKeys) keys.add(k);
        }
        const next: DiscardRecord = {
          viewId,
          id,
          ...(typeId !== undefined ? { typeId } : {}),
          reason,
          discardedAt: Date.now(),
          discardedBackupKeys: [...keys].sort(),
        };
        await writeOpfsAtomic(dir, discardName, JSON.stringify(next));
      });
    },
    async discardCopy(viewId, id, typeId, onlyBackupKeys) {
      await store.markCopyCleaned(viewId, id, 'discard', typeId, onlyBackupKeys);
    },
    async listRecoverableNewerThan(committed) {
      const { records, corrupt, discardedKeys } = await store.scan();
      if (corrupt.length > 0) {
        throw new BackupStoreCorruptError(`Unreadable editor backup metadata: ${corrupt.join(', ')}`, corrupt);
      }
      return filterRecoverableNewerThan(records, committed, discardedKeys);
    },
  };
  return store;
}
