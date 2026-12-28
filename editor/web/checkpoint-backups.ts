// Both the standalone engine and the extension's offscreen engine use this same barrier.
import type { CauldronOptions, CheckpointOutcome } from '../../core/web/cauldron.ts';
import type { WorkbenchBackupBridge } from '../overlay/src/vs/code/browser/chromeExtension/editor-backup-types.ts';
import {
  type DirtyCopySnapshot,
  type EditorBackupManifest,
  EditorLinkFailure,
  webActiveViewRegistry,
  withConfirmedEditorBackups,
} from './editor-backup-barrier.ts';
import { opfsPendingEditorRecoveryStore, runPendingEditorStartupRecovery } from './editor-backup-recovery.ts';
import { finishClosedEditorCleanups } from './editor-backup-cleanup.ts';
import { editorAdmission, isWaiting } from './everything-coming.ts';
import { FOLDER } from './everything-messages.ts';
import { assertManifestCopyMatchesPayload, opfsEditorBackupStore } from './editor-backup-store.ts';
import { attachWorkbenchBackupView, type AttachWorkbenchBackupResult } from './vscode-backup-participant.ts';

export function checkpointBackups(folder: string): NonNullable<CauldronOptions['withEditorBackups']> {
  const store = opfsEditorBackupStore(folder);
  return (commit) => withConfirmedEditorBackups({
    folder,
    async listRestorable(openViews) {
      await finishClosedEditorCleanups(folder, store, openViews);
      const copies = await store.listRestorable(openViews);
      for (const copy of copies) {
        const payload = copy.backupKey && await store.readBackup(copy.backupKey);
        if (!payload) throw new Error('Missing editor backup.');
        assertManifestCopyMatchesPayload(copy, copy.viewId, payload);
      }
      return copies;
    },
  }, commit);
}

// Only the workbench that owns a workspace may restore its drafts. Different frames in a tab
// share sessionStorage, so each workbench gets its own random id, even for the same workspace.
function workspaceOf(viewId?: string): string {
  if (!viewId?.startsWith('workspace:')) throw new Error('Missing editor workspace.');
  const workspace = viewId.slice('workspace:'.length, viewId.lastIndexOf(':'));
  if (!workspace) throw new Error('Unknown editor workspace.');
  return decodeURIComponent(workspace);
}

export async function prepareEditorRecovery(folder: string, outcome: CheckpointOutcome): Promise<void> {
  if (outcome.kind !== 'resumed' || !outcome.editorBackups) return;
  const manifest = outcome.editorBackups;
  const active = new Set(await webActiveViewRegistry(folder).listActive());
  const grouped = new Map<string, EditorBackupManifest>();
  const pending = opfsPendingEditorRecoveryStore(folder);
  const store = opfsEditorBackupStore(folder);
  await finishClosedEditorCleanups(folder, store, active);
  const { discardedKeys, corrupt } = await store.scan();
  if (corrupt.length) throw new Error('Editor backup metadata unreadable.');
  function collect(copy: DirtyCopySnapshot, viewId = copy.viewId): void {
    // The original live editor keeps its buffer through a manual Suspend and Resume.
    if (viewId && active.has(viewId)) return;
    if (!copy.backupKey) throw new Error('Missing editor backup key.');
    if (discardedKeys.has(copy.backupKey)) return;
    const workspaceId = workspaceOf(viewId);
    let project = grouped.get(workspaceId);
    if (!project) {
      project = { barrierRequestId: manifest.barrierRequestId, capturedAt: manifest.capturedAt, views: [], restorable: [] };
      grouped.set(workspaceId, project);
    }
    project.restorable!.push({ ...copy, viewId });
  }
  for (const view of manifest.views) for (const copy of view.copies) collect(copy, view.viewId);
  for (const copy of manifest.restorable ?? []) collect(copy);
  // Complete every handoff even if one project already has unresolved recovery.
  const results = await Promise.allSettled([...grouped].map(([workspaceId, project]) => pending.schedule({
    workspaceId,
    manifest: project,
    recoveryId: manifest.barrierRequestId,
    requestedAt: Date.now(),
  })));
  const failed = results.find((result) => result.status === 'rejected');
  if (failed) throw failed.reason;
}

function lockWorkbench(): (locked: boolean) => void {
  let root: HTMLElement | undefined;
  let focus: HTMLElement | undefined;
  return (locked) => {
    if (locked) {
      if (root) return;
      const workbench = document.querySelector<HTMLElement>('.monaco-workbench');
      if (!workbench) throw new Error('Editor not ready for backup.');
      if (workbench.inert) return;
      const active = document.activeElement;
      if (active instanceof HTMLElement && workbench.contains(active)) focus = active;
      root = workbench;
      root.inert = true;
      document.documentElement.dataset.cauldronBackupLocked = 'true';
    } else if (root) {
      delete document.documentElement.dataset.cauldronBackupLocked;
      root.inert = false;
      root = undefined;
      if (focus?.isConnected && document.hasFocus() && document.activeElement === document.body) {
        focus.focus({ preventScroll: true });
      }
      focus = undefined;
    }
  };
}

type CaptureLink = (id: string, hold: boolean) => Promise<void>;

/** A barrier releases its locks on failure, on success and on owner loss. During a
 * manual Suspend only the engine lifecycle can say whether the old host survived. */
export class EditorLinkLifecycle {
  #running = false;
  #suspending?: PromiseWithResolvers<boolean>;
  #suspension?: AbortController;

  /** A suspended client's port can close before its replacement exists. Refusal ends that wait. */
  get suspension(): AbortSignal | undefined {
    return this.#suspension?.signal;
  }

  endSuspension(): void {
    this.#suspension?.abort();
    this.#suspension = undefined;
  }

  update(phase: string): void {
    if (phase === 'suspending') {
      this.#suspending ??= Promise.withResolvers<boolean>();
      this.#suspension ??= new AbortController();
    } else {
      this.#running = phase === 'running';
      // After a successful Suspend the add-on can publish 'running' before the new port arrives.
      const refused = this.#running && this.#suspending;
      const lost = !this.#running && phase !== 'suspended' && phase !== 'resuming';
      if (refused || lost) this.endSuspension();
      this.#suspending?.resolve(this.#running);
      this.#suspending = undefined;
    }
  }

  async change(link: CaptureLink, closed: () => boolean, id: string, hold: boolean): Promise<void> {
    if (!hold && !(await (this.#suspending?.promise ?? this.#running))) return;
    if (!closed()) await link(id, hold);
  }
}

/** The deadline can expire during a storage flush or while a helper is exiting.
 * Only release a hold that this capture actually requested. */
export function captureWithEditorLink(bridge: WorkbenchBackupBridge, lock: (held: boolean) => void, change: CaptureLink, failed: (error: unknown) => void) {
  let capture: { id: string; ready?: Promise<void> } | undefined;
  return {
    bridge: {
      ...bridge,
      async flushStorage() {
        const view = capture;
        await bridge.flushStorage();
        if (view && view === capture) {
          try {
            await (view.ready ??= change(view.id, true));
          } catch (error) {
            throw new EditorLinkFailure(error);
          }
        }
      },
    },
    setCaptureLocked(locked: boolean) {
      lock(locked);
      if (locked) capture ??= { id: crypto.randomUUID() };
      else {
        const view = capture;
        capture = undefined;
        if (view?.ready) void change(view.id, false).catch(failed);
      }
    },
  };
}

export function editorCheckpointView(folder: string, report: (message: string) => void, lifecycle: EditorLinkLifecycle, change: CaptureLink, whenRunning?: Promise<void>) {
  const store = opfsEditorBackupStore(folder);
  const registry = webActiveViewRegistry(folder);
  const id = crypto.randomUUID();
  let attachment: AttachWorkbenchBackupResult | undefined;
  // The add-on start screen can stay open without ever mounting a workbench.
  // A backup page either sees the blocked view before collecting cleanup requests
  // or keeps the new view waiting here until the backup page exits.
  const admit = async () => navigator.locks.request(editorAdmission(folder), { mode: 'shared' }, () => registry.markBlocked!(id));
  const block = whenRunning ? whenRunning.then(admit) : admit();
  void block.catch(() => report('Editor backups unavailable.'));
  let closed = false;
  window.addEventListener('pagehide', (event) => {
    if (event.persisted) return;
    closed = true;
    attachment?.dispose();
    void block.then((release) => release(), () => {});
  }, { once: true });

  return {
    async run(bridge: WorkbenchBackupBridge, workspaceId?: string) {
      const release = await block;
      if (closed) return;
      // A backup page can close before it finishes moving the drafts.
      if (folder === FOLDER && await isWaiting()) {
        release();
        throw new Error('Restore in progress.');
      }
      if (!workspaceId) throw new Error('Missing workspace.');
      const result = await runPendingEditorStartupRecovery({ folder, workspaceId, bridge, store });
      if (result.status === 'refused') report('Editor recovery failed.');
      attachment = await attachWorkbenchBackupView({
        folder, store, registry,
        viewId: `workspace:${encodeURIComponent(workspaceId)}:${id}`,
        ...captureWithEditorLink(bridge, lockWorkbench(), (id, hold) => lifecycle.change(change, () => closed, id, hold), (error) => {
          if (closed) return;
          console.error('Editor connection failed', error);
          report('Editor connection unavailable.');
        }),
      });
      if (closed) attachment.dispose();
      if (!attachment.registered) report('Editor backups unavailable.');
      release();
    },
    onFailure() {
      report('Editor backups unavailable.');
    },
  };
}
