/// <reference lib="webworker" />
// Copies all files of Cauldron into an archive, and back. The page has the lock of the engine, so nothing changes in the
// meantime.
//
// A file that comes back goes into the folder `coming` first. Only when all of it is there and right, it takes the place
// of what was there before. If the browser is closed in the middle of that, the next page goes on.
import { readTar } from '../../extension/container-tools/agents/tar.ts';
import { isMarked } from '../../machine/src/deleted-files.ts';
import { isCheckpointPath } from '../../machine/src/disk-generation.ts';
import { findPlace, mostInOneFile } from '../../machine/src/images/files-in-memory.ts';
import type { Item } from '../../desktop/src/model/folder/folder.ts';
import { archiveOf, sizeOf } from '../../desktop/src/model/folder/archive.ts';
import { opfsBackupDir, withBackupStoreLock } from './editor-backup-store.ts';
import { editorBackupInUse } from './editor-backup-barrier.ts';
import { prepareImages } from './backup-images.ts';
import { backupSettings, checkedSettings, prepareSettingsRestore } from './backup-settings.ts';
import { portableSettings } from './portable-settings.ts';
import { BACKUP_VERSION, COMING, EMPTIED, FOLDER, REPLACING, type About, type FromWorker, type ToWorker } from './everything-messages.ts';
import { checkDatabaseTargets, readDatabases, validDatabases, writeDatabases, type Database } from './databases.ts';

const FILES = 'files/';
const ABOUT = 'about.json';
const DATABASES = 'databases.json';
const LOCAL = 'local-storage.json';
/** What the browser's limit, a full disk, and local Suspend checkpoints need. None belong in a portable backup. */
const LEFT_OUT = ['machine/room', 'machine/reserve'];
const isLeftOut = (path: string): boolean => LEFT_OUT.includes(path) || isCheckpointPath(path);
/** How many bytes to copy between two messages. */
const TELL_EVERY = 16 << 20;
/** After the last window is closed, Chrome needs a moment to close its files. */
const PATIENCE = 5000;

const tell = (message: FromWorker, transfer: Transferable[] = []) => postMessage(message, { transfer });
const text = async (file: Blob) => JSON.parse(await file.text());
const asFile = (name: string, value: unknown) => new File([JSON.stringify(value)], name);

let busy = false;
let canFinish = false;
onmessage = async ({ data }: MessageEvent<ToWorker>) => {
  // The page has the engine lock, but a second message can arrive while this worker is awaiting OPFS.
  if (busy) return tell({ type: 'problem', text: 'Backup or restore in progress.' });
  busy = true;
  try {
    if (data.type === 'save') await save(data.localStorage, data.includeImages);
    else if (data.type === 'read') await read(data.file);
    else if (data.type === 'replace') {
      canFinish = false;
      await replace(data.editorCleanups);
    } else if (data.type === 'forget' || data.type === 'finish') {
      await clearStaging(await navigator.storage.getDirectory(), data.type);
      tell({ type: 'forgotten' });
    }
  } catch (error) {
    tell({ type: 'problem', text: reasonOf(error) });
  } finally {
    busy = false;
  }
};

function reasonOf(error: unknown): string {
  const { name, message } = error as Error;
  if (name === 'QuotaExceededError') return 'Insufficient disk space for the uncompressed backup.';
  return message || name;
}

const ignoreMissing = (error: Error) => {
  if (error.name !== 'NotFoundError') throw error;
};

async function clearStaging(root: FileSystemDirectoryHandle, action: 'forget' | 'finish'): Promise<void> {
  const coming = await root.getDirectoryHandle(COMING).catch(ignoreMissing);
  if (coming) {
    if (action === 'finish') {
      if (!canFinish) throw new Error('Restore is incomplete.');
      // Once committed, even a partial cleanup must not trigger another restore on startup.
      await coming.removeEntry(REPLACING).catch(ignoreMissing);
    } else if (await coming.getFileHandle(REPLACING).catch(ignoreMissing)) {
      throw new Error('Restore in progress.');
    }
    await root.removeEntry(COMING, { recursive: true }).catch(ignoreMissing);
  }
  canFinish = false;
}

// --- Save ------------------------------------------------------------------------------------

async function save(localStorage: Record<string, string>, includeImages: boolean): Promise<void> {
  const root = await navigator.storage.getDirectory();
  const folder = await root.getDirectoryHandle(FOLDER).catch(() => null);
  if (!folder) throw new Error('No local Cauldron data to back up.');
  if (await isMarked(FOLDER)) throw new Error('Backup unavailable because the browser deleted local Cauldron data.');
  const files: Item[] = [];
  for await (const { path, handle } of filesIn(folder)) {
    // An interrupted unpack or upload can leave large temporary files outside the image catalog.
    if (!includeImages && /^machine\/layer-(?:new|push)-[^/]+$/.test(path)) continue;
    if (!isLeftOut(path)) files.push({ path, file: await handle.getFile() });
  }
  const downloads = await prepareImages(files, includeImages);
  const settings = await backupSettings();
  const bytes = files.reduce((sum, { file }) => sum + file!.size, 0);
  const about: About = { version: BACKUP_VERSION, made: new Date().toISOString(), files: files.length, bytes, downloads, settings };
  const items: Item[] = [
    { path: ABOUT, file: asFile(ABOUT, about) },
    { path: DATABASES, file: asFile(DATABASES, await readDatabases()) },
    { path: LOCAL, file: asFile(LOCAL, portableSettings(localStorage)) },
    ...files.map(({ path, file }) => ({ path: FILES + path, file })),
  ];
  const archive = archiveOf(items, (path) => {
    throw new Error(`${path} cannot be read`);
  });
  const stream = archive.pipeThrough(counted(sizeOf(items))).pipeThrough(new CompressionStream('gzip') as TransformStream<Uint8Array, Uint8Array>);
  tell({ type: 'stream', stream, about }, [stream]);
}

async function* filesIn(folder: FileSystemDirectoryHandle, prefix = ''): AsyncGenerator<{ path: string; handle: FileSystemFileHandle }> {
  for await (const [name, entry] of folder.entries()) {
    if (entry.kind === 'directory') yield* filesIn(entry as FileSystemDirectoryHandle, `${prefix}${name}/`);
    else yield { path: prefix + name, handle: entry as FileSystemFileHandle };
  }
}

/** Says how much has gone through. */
function counted(total: number): TransformStream<Uint8Array, Uint8Array> {
  let [done, told] = [0, 0];
  return new TransformStream({
    transform(piece, controller) {
      controller.enqueue(piece);
      done += piece.length;
      if (done - told < TELL_EVERY) return;
      told = done;
      tell({ type: 'progress', part: done / total });
    },
  });
}

// --- Check and put back ----------------------------------------------------------------------

class BackupHeaderError extends Error {}

/** Never interpret a newer header using an older layout, even on recovery after a restart. */
async function readAbout(file: File): Promise<About> {
  const invalid = new BackupHeaderError('Invalid backup metadata.');
  try {
    const raw = await text(file);
    if (!Number.isSafeInteger(raw?.version) || raw.version < 1) throw invalid;
    if (raw.version > BACKUP_VERSION) {
      throw new BackupHeaderError(`Backup format v${raw.version} is newer than this version supports. Update Cauldron before restoring.`);
    }
    const { made, files, bytes } = raw;
    if (typeof made !== 'string' || !Number.isFinite(Date.parse(made))
      || !Number.isSafeInteger(files) || files < 0 || !Number.isSafeInteger(bytes) || bytes < 0) throw invalid;
    switch (raw.version) {
      case 1:
        if ('downloads' in raw || 'settings' in raw) throw invalid;
        return { version: 1, made, files, bytes };
      case 2: {
        const { downloads, settings } = raw;
        if (!Number.isSafeInteger(downloads) || downloads < 0 || downloads > files || !settings) throw invalid;
        return { version: 2, made, files, bytes, downloads, settings: checkedSettings(settings) };
      }
      default:
        throw invalid;
    }
  } catch (error) {
    if (error instanceof BackupHeaderError) throw error;
    throw invalid;
  }
}

/** Read the staged files again on confirmation, including after a browser restart. */
async function metadata(folder: FileSystemDirectoryHandle) {
  const read = async (name: string) => text(await (await folder.getFileHandle(name)).getFile());
  let result;
  try {
    const about = await readAbout(await (await folder.getFileHandle(ABOUT)).getFile());
    const databases: Database[] = await read(DATABASES);
    const localStorage: Record<string, string> = await read(LOCAL);
    const settings = localStorage && typeof localStorage === 'object' && !Array.isArray(localStorage)
      && Object.values(localStorage).every(value => typeof value === 'string');
    if (settings && validDatabases(databases)) result = { about, databases, localStorage };
  } catch (error) {
    if (error instanceof BackupHeaderError) throw error;
    throw new Error('Invalid backup metadata.', { cause: error });
  }
  if (!result) throw new Error('Invalid backup metadata.');
  await checkDatabaseTargets(result.databases);
  return result;
}

async function read(file: File): Promise<void> {
  const root = await navigator.storage.getDirectory();
  await clearStaging(root, 'forget');
  const coming = await root.getDirectoryHandle(COMING, { create: true });
  try {
    await unpack(file, coming);
  } catch (error) {
    await clearStaging(root, 'forget');
    throw error;
  }
}

async function unpack(file: File, coming: FileSystemDirectoryHandle): Promise<void> {
  const archive = file.stream().pipeThrough(counted(file.size)).pipeThrough(new DecompressionStream('gzip') as TransformStream<Uint8Array, Uint8Array>);
  let about: About | undefined;
  let [files, bytes] = [0, 0];
  let [skippedFiles, skippedBytes] = [0, 0];
  try {
    for await (const { path, size, content } of readTar(archive)) {
      // Only this worker may create the two recovery markers.
      if (!path.startsWith(FILES) && ![ABOUT, DATABASES, LOCAL].includes(path)) throw new Error('Unexpected backup entry.');
      if (path.startsWith(FILES) && isCheckpointPath(path.slice(FILES.length))) {
        await drain(content, size);
        skippedFiles++;
        skippedBytes += size;
      } else {
        const place = await fileAt(coming, path);
        await write(place, content, size);
        if (path === ABOUT) {
          if (about) throw new BackupHeaderError('Duplicate backup header.');
          about = await readAbout(await place.getFile());
        }
      }
      if (!about) break;
      if (path.startsWith(FILES)) [files, bytes] = [files + 1, bytes + size];
    }
  } catch (error) {
    if (error instanceof BackupHeaderError || (error as Error).name === 'QuotaExceededError') throw error;
    throw new Error(about ? `Damaged or incomplete backup: ${(error as Error).message}` : 'Invalid Cauldron backup.');
  }
  if (!about) throw new Error('Invalid Cauldron backup.');
  if (files !== about.files || bytes !== about.bytes) throw new Error(`Damaged backup: ${files} of ${about.files} files.`);
  await metadata(coming);
  // Older archives counted local checkpoints. After a restart only the portable files should be expected.
  if (skippedFiles) {
    about = { ...about, files: files - skippedFiles, bytes: bytes - skippedBytes };
    const staged = asFile(ABOUT, about);
    await write(await fileAt(coming, ABOUT), staged.stream(), staged.size);
  }
  tell({ type: 'read', about });
}

/** The browser refuses names such as `..`, so nothing gets out of this folder. */
async function placeFor(folder: FileSystemDirectoryHandle, path: string) {
  const names = path.split('/');
  const name = names.pop()!;
  for (const outer of names) folder = await folder.getDirectoryHandle(outer, { create: true });
  return { folder, name };
}

async function fileAt(root: FileSystemDirectoryHandle, path: string): Promise<FileSystemFileHandle> {
  const { folder, name } = await placeFor(root, path);
  return folder.getFileHandle(name, { create: true });
}

interface Handle {
  write(from: Uint8Array, options: { at: number }): number;
  truncate(size: number): void;
  flush(): void;
  close(): void;
}

async function drain(content: ReadableStream<Uint8Array>, size: number): Promise<void> {
  let at = 0;
  for await (const piece of content) at += piece.length;
  if (at !== size) throw new Error('A file ends too early');
}

async function write(file: FileSystemFileHandle, content: ReadableStream<Uint8Array>, size: number): Promise<void> {
  await findPlace().catch(() => {});
  if (size > mostInOneFile()) throw new DOMException('', 'QuotaExceededError');
  const handle = await (file as unknown as { createSyncAccessHandle(): Promise<Handle> }).createSyncAccessHandle();
  try {
    handle.truncate(0);
    let at = 0;
    for await (const piece of content) {
      if (handle.write(piece, { at }) < piece.length) throw new DOMException('', 'QuotaExceededError');
      at += piece.length;
    }
    if (at !== size) throw new Error('A file ends too early');
    // This is what people rely on when everything else is gone.
    handle.flush();
  } finally {
    handle.close();
  }
}

/** After the old disk is gone, the backup may be split across two folders. Keep just the handles still to move. */
async function remainingFiles(about: About, staged: FileSystemDirectoryHandle | void, moved: FileSystemDirectoryHandle | void) {
  const pending = new Map<string, FileSystemFileHandle>();
  let [files, bytes] = [0, 0];
  for (const folder of [staged, moved]) {
    if (!folder) continue;
    for await (const { path, handle } of filesIn(folder)) {
      if (isCheckpointPath(path)) continue;
      if (pending.has(path)) throw new Error('Duplicate backup file.');
      if (folder === staged) pending.set(path, handle);
      files++;
      bytes += (await handle.getFile()).size;
    }
  }
  if (files !== about.files || bytes !== about.bytes) throw new Error('Backup files are missing or damaged.');
  return pending;
}

const move = (file: FileSystemFileHandle, folder: FileSystemDirectoryHandle, name: string) =>
  (file as unknown as { move(folder: FileSystemDirectoryHandle, name: string): Promise<void> }).move(folder, name);

async function stageJson(coming: FileSystemDirectoryHandle, name: string, value: unknown) {
  const data = asFile(name, value);
  const file = await fileAt(coming, name);
  await write(file, data.stream(), data.size);
  return file;
}

interface DraftMove {
  name: string;
  files: Record<string, number>;
}

/** A retry may move the remaining files only if each original is still present on exactly one side. */
async function checkDraftMove(plan: DraftMove, remaining: Map<string, FileSystemFileHandle>, saved: FileSystemDirectoryHandle) {
  const retained = new Map(await Array.fromAsync(saved.entries()));
  const expected = Object.entries(plan.files);
  const incomplete = new Error('Previous editor backups are incomplete.');
  if (!expected.length || expected.length !== remaining.size + retained.size) throw incomplete;
  for (const [name, size] of expected) {
    const file = remaining.get(name) ?? retained.get(name);
    if (file?.kind !== 'file' || (await (file as FileSystemFileHandle).getFile()).size !== size) throw incomplete;
  }
}

/** Startup recovery and Suspend both scan the top level of the editor store, beside the disk.
 * Keep this disk's drafts, pending recoveries and cleanup receipts together below that level. */
async function beginReplacement(coming: FileSystemDirectoryHandle, cleanups: Record<string, string>) {
  const marker = await coming.getFileHandle(REPLACING).catch(ignoreMissing);
  const previous = marker && await marker.getFile();
  const drafts = await opfsBackupDir(FOLDER, false);
  const remaining = new Map<string, FileSystemFileHandle>();
  if (drafts) {
    for await (const [name, entry] of drafts.entries()) {
      if (entry.kind === 'file' && (/\.(?:bin|meta\.json|discard\.json)$/.test(name) || /^pending-recovery\..+\.json$/.test(name))) {
        remaining.set(name, entry as FileSystemFileHandle);
      }
    }
  }
  const receipt = 'cleanup.json';
  let plan: DraftMove;
  if (previous && previous.size) {
    plan = await text(previous);
    if (!/^before-[a-f0-9-]{36}$/.test(plan?.name) || !plan.files || typeof plan.files !== 'object' || Array.isArray(plan.files)) {
      throw new Error('Invalid editor recovery data.');
    }
    const staged = await coming.getFileHandle(receipt).catch(ignoreMissing);
    if (staged) remaining.set(receipt, staged);
  } else {
    if (Object.keys(cleanups).length) remaining.set(receipt, await stageJson(coming, receipt, cleanups));
    if (!remaining.size) {
      if (!marker) await mark(coming, REPLACING);
      return;
    }
    // Publish the destination and complete file list atomically before the first move.
    plan = { name: `before-${crypto.randomUUID()}`, files: {} };
    for (const [name, file] of remaining) plan.files[name] = (await file.getFile()).size;
    await move(await stageJson(coming, 'editor-recovery.json', plan), coming, REPLACING);
  }
  const store = drafts ?? (await opfsBackupDir(FOLDER, true))!;
  const saved = await store.getDirectoryHandle(plan.name, { create: true });
  await checkDraftMove(plan, remaining, saved);
  for (const [name, file] of remaining) await move(file, saved, name);
}

/** Every step can be done again, in case the browser is closed in the middle. */
async function replace(editorCleanups: Record<string, string> = {}): Promise<void> {
  const root = await navigator.storage.getDirectory();
  const coming = await root.getDirectoryHandle(COMING);
  const { about, databases, localStorage } = await metadata(coming);
  const emptied = await coming.getFileHandle(EMPTIED).catch(ignoreMissing);
  const staged = await coming.getDirectoryHandle('files').catch(ignoreMissing);
  const moved = emptied ? await root.getDirectoryHandle(FOLDER).catch(ignoreMissing) : undefined;
  const pending = await remainingFiles(about, staged, moved);
  const restoreSettings = about.settings && await prepareSettingsRestore(about.settings, !!emptied);
  // The engine and disk are stopped, but a mounted editor can still finish a delayed backup.
  const started = await withBackupStoreLock(FOLDER, async () => {
    if (await editorBackupInUse(FOLDER)) return false;
    await beginReplacement(coming, editorCleanups);
    return true;
  });
  if (!started) return tell({ type: 'editor-busy' });
  if (!emptied) {
    await patiently(() => root.removeEntry(FOLDER, { recursive: true }).catch(ignoreMissing));
    await mark(coming, EMPTIED);
  }
  if (pending.size) {
    const disk = moved || await root.getDirectoryHandle(FOLDER, { create: true });
    for (const [path, handle] of pending) {
      const { folder, name } = await placeFor(disk, path);
      await move(handle, folder, name);
    }
  }
  await writeDatabases(databases);
  await restoreSettings?.();
  canFinish = true;
  tell({ type: 'replaced', localStorage: portableSettings(localStorage), about });
}

const mark = async (folder: FileSystemDirectoryHandle, name: string) => write(await fileAt(folder, name), new Blob([]).stream(), 0);

async function patiently(act: () => Promise<void>): Promise<void> {
  for (const end = Date.now() + PATIENCE; ; await new Promise((resolve) => setTimeout(resolve, 100))) {
    try {
      return await act();
    } catch (error) {
      if (Date.now() > end) throw error;
    }
  }
}
