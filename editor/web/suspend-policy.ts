// Shared startup policy, lifecycle types, failure reason mapping, and serialized toolbar-state applier.
// Single implementation shared by the standalone page and the browser add-on.

import type {
  CheckpointProbe as DurableCheckpointProbe, DurableProbe as DurableStateProbe, SavedCheckpoint, StartMode,
} from '../../core/web/cauldron.ts';
import type { EnvironmentSettings } from './environment-settings.ts';

export type { DurableCheckpointProbe, DurableStateProbe, StartMode };

export type EnvironmentPhase = 'stopped' | 'starting' | 'running' | 'suspending' | 'suspended' | 'resuming';

export type ToolbarState = 'stopped' | 'running' | 'suspended';

export const TOOLBAR_TITLES: Readonly<Record<ToolbarState, string>> = Object.freeze({
  stopped: 'Cauldron — Stopped',
  running: 'Cauldron — Running',
  suspended: 'Cauldron — Suspended',
});

export type StartupTrigger = 'browser-startup' | 'view-open' | 'worker-wake' | 'extension-update';

export type SuspendReason = Exclude<DurableCheckpointProbe['status'], 'none'> | 'no-checkpoint';

export type StartupDecision =
  | { action: 'attach' }
  | { action: 'stay-stopped' }
  | { action: 'start'; mode: 'fresh'; reason: 'cold-install' }
  | { action: 'start'; mode: 'resume'; reason: 'auto-resume' }
  | { action: 'stay-suspended'; reason: SuspendReason; message?: string };

export interface StartupContext {
  /** True ONLY when the engine itself is alive and running (NOT when a live owner is still suspended). */
  hasLiveEngine: boolean;
  /** True when a live lifecycle owner already established non-running state in this session. */
  hasLiveOwner?: boolean;
  trigger: StartupTrigger;
  /** Standalone web page applies resumeOnStartup on view-open after a real return; extension uses browser-startup. */
  allowAutoResumeOnViewOpen?: boolean;
  probe: DurableStateProbe;
  settings: EnvironmentSettings;
}

export const SUSPEND_MESSAGES = Object.freeze({
  onlyFiles: 'Resume restarts programs from saved files.',
  noSpace: 'Not enough space for a checkpoint.',
  backupFailed: 'Could not save unsaved editor changes.',
  editorBusy: 'Editor connection busy.',
  closeEditor: 'Close the environment editor before suspending.',
  editorUnavailable: 'Editor connection unavailable.',
  retentionFailed: 'Could not keep newer files for recovery.',
  suspendFailed: 'Could not save checkpoint.',
  resumeFailed: 'Could not resume.',
  automaticCheckpointFailed: 'Automatic checkpoints could not start.',
});

export function filesOnlyWarning(status: DurableCheckpointProbe['status']): string {
  return status === 'disk-newer' ? 'Resume restarts programs with newer files.' : SUSPEND_MESSAGES.onlyFiles;
}

export function checkpointGeneration(checkpoint: DurableCheckpointProbe): number | undefined {
  const generation = 'generation' in checkpoint ? checkpoint.generation : undefined;
  return generation !== undefined && Number.isSafeInteger(generation) && generation > 0 ? generation : undefined;
}

export function reasonForUnusable(status: Exclude<DurableCheckpointProbe['status'], 'ready'>): SuspendReason {
  return status === 'none' ? 'no-checkpoint' : status;
}

/** A different checkpoint, or a different warning for the same checkpoint, needs a new choice. */
export function changedCheckpoint(
  { explicitlyStopped, checkpoint }: DurableStateProbe,
  expectedGeneration: number | undefined,
  expectedStatus: DurableCheckpointProbe['status'],
) {
  if (explicitlyStopped) return { phase: 'stopped' as const };
  const generation = checkpointGeneration(checkpoint);
  if (checkpoint.status === expectedStatus && generation === expectedGeneration) return;
  const filesOnly = checkpoint.status === 'ready' ? undefined : checkpoint.status;
  return {
    phase: 'suspended' as const, generation, filesOnly,
    savedAt: 'savedAt' in checkpoint ? checkpoint.savedAt : undefined,
    reason: filesOnly ? reasonForUnusable(filesOnly) : 'ready' as const,
    message: filesOnly ? filesOnlyWarning(filesOnly) : 'Checkpoint changed.',
  };
}

/** Cleanup runs after the durable commit. It cannot turn a saved checkpoint into a failed save. */
export function checkpointWarning({ cleanupError }: Pick<SavedCheckpoint, 'cleanupError'>): string | undefined {
  if (!cleanupError) return;
  console.error('Checkpoint cleanup failed', cleanupError);
  return 'Checkpoint saved, but cleanup failed.';
}

// The offscreen host transports only error.message. Accept exact values across that boundary.
export function editorLinkMessage(error: unknown): string | undefined {
  const message = error instanceof Error ? error.message : error;
  if (message === SUSPEND_MESSAGES.editorBusy || message === SUSPEND_MESSAGES.closeEditor ||
      message === SUSPEND_MESSAGES.editorUnavailable) return message;
}

/** Maps raw runtime/storage errors to one concise, real-reason sentence without raw dumps or routine filler. */
export function formatFailureReason(error: unknown, kind: 'suspend' | 'resume' | 'checkpoints'): string {
  const link = kind === 'suspend' && editorLinkMessage(error);
  if (link) return link;
  const raw = error instanceof Error ? `${error.name} ${error.message}` : String(error ?? '');
  if (/ENOSPC|QuotaExceededError|no space|not enough space|disk full/i.test(raw)) {
    return SUSPEND_MESSAGES.noSpace;
  }
  if (kind === 'suspend' && /cannot participate in backups|backup lock registry is unavailable/i.test(raw)) {
    return 'Editor backups unavailable.';
  }
  if (kind === 'suspend' && /backup|unsaved|editor/i.test(raw)) {
    return SUSPEND_MESSAGES.backupFailed;
  }
  if (kind === 'resume' && /retain|recovery/i.test(raw)) {
    return SUSPEND_MESSAGES.retentionFailed;
  }
  if (kind === 'checkpoints') return SUSPEND_MESSAGES.automaticCheckpointFailed;
  return kind === 'suspend' ? SUSPEND_MESSAGES.suspendFailed : SUSPEND_MESSAGES.resumeFailed;
}

/**
 * Shared startup decision for both standalone page and browser extension.
 * - Live running engine or live owner in session: attach without restarting or resuming.
 * - Worker wake or extension update: reconcile durable state only, never auto-start or auto-resume.
 * - Cold install: start fresh on view open (extension background stays stopped until opened).
 * - Returning environment: open suspended unless resumeOnStartup is true on an eligible startup trigger
 *   with a ready checkpoint matching the disk.
 */
export function decideStartup({
  hasLiveEngine,
  hasLiveOwner = false,
  trigger,
  allowAutoResumeOnViewOpen = false,
  probe,
  settings,
}: StartupContext): StartupDecision {
  if (hasLiveEngine || hasLiveOwner) return { action: 'attach' };
  if (probe.explicitlyStopped) return { action: 'stay-stopped' };
  if (probe.isColdInstall) {
    return trigger === 'view-open'
      ? { action: 'start', mode: 'fresh', reason: 'cold-install' }
      : { action: 'stay-stopped' };
  }

  const canAutoResume =
    settings.resumeOnStartup === true &&
    (trigger === 'browser-startup' || (trigger === 'view-open' && allowAutoResumeOnViewOpen));

  // Never restart programs against newer files without a manual choice.
  if (probe.checkpoint.status === 'ready') {
    return canAutoResume
      ? { action: 'start', mode: 'resume', reason: 'auto-resume' }
      : { action: 'stay-suspended', reason: 'ready' };
  }

  return {
    action: 'stay-suspended',
    reason: reasonForUnusable(probe.checkpoint.status),
    message: filesOnlyWarning(probe.checkpoint.status),
  };
}

export function isNewerSnapshot(
  incoming: Pick<ToolbarTarget, 'epoch' | 'revision'>,
  current: Pick<ToolbarTarget, 'epoch' | 'revision'>,
): boolean {
  if (incoming.epoch !== current.epoch) return incoming.epoch > current.epoch;
  return incoming.revision > current.revision;
}

export interface ToolbarTarget {
  toolbarState: ToolbarState;
  toolbarTitle: string;
  epoch: number;
  revision: number;
}

/**
 * Serialized toolbar write queue shared by the extension background worker.
 * - Re-checks latest target BEFORE and AFTER every awaited write so a newer Stop/Running/Suspended wins.
 * - If an in-flight write rejects while a newer update is queued, the newer update STILL executes cleanly
 *   and updates the actual icon and accessible title (never dropped by a cleared pending flag).
 * - Ignores stale lower-epoch or lower-revision requests and skips redundant writes already committed.
 */
export function createToolbarApplier(
  write: (state: ToolbarState, title: string) => Promise<void>,
): (snapshot: ToolbarTarget) => Promise<void> {
  let latest: ToolbarTarget | undefined;
  let lastCommitted: ToolbarTarget | undefined;
  let queue: Promise<void> = Promise.resolve();

  return (snapshot) => {
    if (latest && !isNewerSnapshot(snapshot, latest)) return queue;
    const requested: ToolbarTarget = {
      toolbarState: snapshot.toolbarState,
      toolbarTitle: snapshot.toolbarTitle,
      epoch: snapshot.epoch,
      revision: snapshot.revision,
    };
    latest = requested;

    const run = queue.then(async () => {
      while (latest && latest !== lastCommitted) {
        const target = latest;
        await write(target.toolbarState, target.toolbarTitle);
        lastCommitted = target;
      }
    });
    // Keep queue alive for subsequent updates even when an earlier write rejects.
    queue = run.catch(() => {});
    return run;
  };
}
