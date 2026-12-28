// Older container names can now belong to someone else's files. Only a person
// can decide where a copy belongs. Never reopen, reassign or retire these slots.
import { archiveOf } from '../../desktop/src/model/folder/archive.ts';
import type { Workbench } from '../../extension/container-tools/page.ts';
import { answerOf } from './databases.ts';
import { webActiveViewRegistry } from './editor-backup-barrier.ts';
import { parseCleanup } from './editor-backup-cleanup.ts';
import { assertManifestCopyMatchesPayload, BackupStoreCorruptError, opfsEditorBackupStore, selectRestorableCopies } from './editor-backup-store.ts';
import { EDITOR_CLEANUP_PREFIX } from './portable-settings.ts';

const legacy = /^workspace:container-([a-zA-Z0-9][a-zA-Z0-9_.-]*):[^:]+$/;
const prefix = '/User/Backups/container-';
const hotExit = /^\/User\/Backups\/container-([a-zA-Z0-9][a-zA-Z0-9_.-]*)\/([^/]+)\/-?[0-9a-f]+$/;

interface Draft {
  container: string;
  resource: string;
  source: 'Hot Exit' | 'Checkpoint';
  capturedAt?: number;
  bytes: Uint8Array;
}

async function activeContainers(folder: string): Promise<Set<string>> {
  const active = await webActiveViewRegistry(folder).listActive();
  return new Set(active.flatMap(view => legacy.exec(view)?.[1] ?? []));
}

function fromHotExit(container: string, scheme: string, raw: unknown): Draft | undefined {
  const bytes = typeof raw === 'string' ? new TextEncoder().encode(raw) : raw;
  if (!(bytes instanceof Uint8Array)) return;
  const end = bytes.indexOf(10);
  if (end <= 0 || end >= 10000) return;
  const header = new TextDecoder().decode(bytes.subarray(0, end));
  const space = header.indexOf(' ');
  if (space < 1 || !header.startsWith(scheme + ':')) return;
  try {
    if (typeof JSON.parse(header.slice(space + 1))?.typeId !== 'string') return;
  } catch {
    return;
  }
  return { container, resource: header.slice(0, space), source: 'Hot Exit', bytes: bytes.subarray(end + 1) };
}

// The VS Code browser provider stores a URI, a space, JSON and a newline before
// each payload. Inspect only records under the old single-folder workspace IDs.
async function* nativeDrafts(active: Set<string>, skipped: () => void): AsyncGenerator<Draft> {
  const name = 'vscode-web-db';
  if (!(await indexedDB.databases()).some(db => db.name === name)) return;
  const open = indexedDB.open(name);
  open.onupgradeneeded = () => open.transaction?.abort();
  const db = await answerOf(open);
  try {
    const store = 'vscode-userdata-store';
    if (!db.objectStoreNames.contains(store)) return;
    const files = () => db.transaction(store, 'readonly').objectStore(store);
    const keys = await answerOf(files().getAllKeys(IDBKeyRange.bound(prefix, prefix + '\uffff')));
    for (const key of keys) {
      const match = typeof key === 'string' && hotExit.exec(key);
      if (!match || active.has(match[1]!)) continue;
      let raw: unknown;
      try {
        raw = await answerOf(files().get(key));
      } catch (error) {
        skipped();
        console.warn('Unreadable Hot Exit draft', error);
        continue;
      }
      // A concurrent Save can remove a key between the two transactions.
      if (raw === undefined) continue;
      const draft = fromHotExit(match[1]!, match[2]!, raw);
      if (draft) yield draft;
      else skipped();
    }
  } finally {
    db.close();
  }
}

// A Save or Discard can already be recorded while cleanup is still queued.
function pendingCleanup(folder: string): Set<string> {
  const prefix = EDITOR_CLEANUP_PREFIX + encodeURIComponent(folder) + ':';
  const keys = new Set<string>();
  const { localStorage } = window;
  for (const name of Object.keys(localStorage)) {
    if (!name.startsWith(prefix)) continue;
    const text = localStorage.getItem(name);
    if (text === null) continue;
    const cleanup = parseCleanup(name, text);
    if (legacy.test(cleanup.viewId)) for (const key of cleanup.keys) keys.add(key);
  }
  return keys;
}

async function* checkpointDrafts(folder: string, active: Set<string>, skipped: () => void): AsyncGenerator<Draft> {
  if (!navigator.storage?.getDirectory) return;
  const store = opfsEditorBackupStore(folder);
  const { records, discardedKeys, corrupt } = await store.scan();
  const older = records.filter(record => {
    const name = legacy.exec(record.viewId)?.[1];
    return name && !active.has(name);
  });
  const copies = selectRestorableCopies(older, new Set(), discardedKeys);
  if (!copies.length) return;
  // Unreadable cleanup metadata can hide a Save or Discard. Never guess
  // which checkpoint to include. Native drafts are independent.
  if (corrupt.length) throw new BackupStoreCorruptError('Checkpoint list unreadable.', corrupt);
  const cleaned = pendingCleanup(folder);
  for (const copy of copies) {
    const container = copy.viewId && legacy.exec(copy.viewId)?.[1];
    if (!container || active.has(container) || !copy.backupKey || cleaned.has(copy.backupKey)) continue;
    try {
      const payload = await store.readBackup(copy.backupKey);
      if (!payload) {
        skipped();
        continue;
      }
      assertManifestCopyMatchesPayload(copy, copy.viewId, payload);
      yield { container, resource: copy.id, source: 'Checkpoint', capturedAt: payload.meta.capturedAt, bytes: payload.bytes };
    } catch (error) {
      skipped();
      console.warn('Unreadable draft', error);
    }
  }
}

type Problem = 'unreadable' | 'unavailable';

async function* drafts(folder: string, failed: (reason: Problem) => void): AsyncGenerator<Draft> {
  const active = await activeContainers(folder);
  const skipped = () => failed('unreadable');
  try {
    if (typeof indexedDB !== 'undefined') yield* nativeDrafts(active, skipped);
  } catch (error) {
    failed('unavailable');
    console.warn('Hot Exit check failed', error);
  }
  try {
    yield* checkpointDrafts(folder, active, skipped);
  } catch (error) {
    failed('unavailable');
    console.warn('Checkpoint check failed', error);
  }
}

async function downloadDrafts(folder: string): Promise<boolean> {
  let partial = false;
  const items = [];
  const index = [];
  for await (const { bytes, ...info } of drafts(folder, () => { partial = true; })) {
    // The original name and URI belong in the index, never in archive paths.
    const path: string = 'draft-' + (items.length + 1);
    items.push({ path, file: new File([bytes.slice()], path), isProgram: false });
    index.push({ file: path, ...info });
  }
  if (!items.length) throw new Error('No closed drafts.');
  items.push({ path: 'index.json', file: new File([JSON.stringify(index, null, 2)], 'index.json'), isProgram: false });
  const file = await new Response(archiveOf(items)).blob();
  const active = await activeContainers(folder);
  if (index.some(draft => active.has(draft.container))) throw new Error('Draft in use.');
  const link = document.createElement('a');
  link.download = partial ? 'cauldron-drafts-partial.tar' : 'cauldron-drafts.tar';
  const url = URL.createObjectURL(file);
  link.href = url;
  try {
    link.click();
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
  return partial;
}

// Release the database connection and payload before waiting for a choice.
async function checkDrafts(folder: string): Promise<'available' | Problem | undefined> {
  let issue: Problem | undefined;
  const failed = (reason: Problem) => {
    // A store that could not be checked may still contain a readable draft.
    if (issue !== 'unavailable') issue = reason;
  };
  try {
    for await (const _draft of drafts(folder, failed)) return 'available';
    return issue;
  } catch (error) {
    // Without a list of active owners, neither source is safe to offer.
    console.warn('Draft owner check failed', error);
    return 'unavailable';
  }
}

let shownHere = false;
function alreadyShown(key: string, mark = false): boolean {
  try {
    if (sessionStorage.getItem(key)) return true;
    if (mark) sessionStorage.setItem(key, '1');
    return false;
  } catch {
    // If tab storage is refused, remember the notice in this frame only.
    if (shownHere) return true;
    if (mark) shownHere = true;
    return false;
  }
}

export async function offerOlderDrafts(folder: string, ui: Workbench['window'], visible: () => boolean): Promise<void> {
  const shown = 'cauldron-older-drafts:' + folder;
  if (!visible() || alreadyShown(shown)) return;
  let status = await checkDrafts(folder);
  if (!status || !visible() || alreadyShown(shown, true)) return;
  while (status === 'unavailable') {
    if (await ui.showInformationMessage('Older draft check failed.', 'Try Again') !== 'Try Again') return;
    status = await checkDrafts(folder);
    if (!status || !visible()) return;
  }
  if (status === 'unreadable') {
    await ui.showInformationMessage('Older drafts unreadable.');
    return;
  }
  let message = 'Older container drafts available.';
  let action = 'Download drafts';
  while (await ui.showInformationMessage(message, action) === action) {
    try {
      if (await downloadDrafts(folder)) await ui.showInformationMessage('Some drafts could not be copied.');
      return;
    } catch (error) {
      console.error('Draft download failed', error);
      message = 'Draft download failed.';
      action = 'Try Again';
    }
  }
}
