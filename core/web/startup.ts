/** Decide whether the folder still matches the requested start, after acquiring ownership. */

import type { DurableProbe } from './probe.ts';
import type { CheckpointOutcome, StartMode } from './worker.ts';

type Plan = { expectedGeneration?: number; preserveGeneration?: number } | { refused: CheckpointOutcome };

export function planStartup(
  { explicitlyStopped, isColdInstall, checkpoint }: DurableProbe,
  mode: StartMode,
  expectedGeneration: number | undefined,
  automatic: boolean,
  filesOnly: DurableProbe['checkpoint']['status'] | false,
  fallbackAfterRefusal: boolean,
): Plan {
  if ((automatic || mode === 'resume' || filesOnly) && explicitlyStopped) {
    return { refused: { kind: 'failed', reason: 'Cauldron was stopped.' } };
  }
  if (filesOnly) {
    const generation = 'generation' in checkpoint && checkpoint.generation > 0 ? checkpoint.generation : undefined;
    // Even the same generation can require a different warning when the disk changes.
    if (isColdInstall || generation !== expectedGeneration || filesOnly !== checkpoint.status ||
        (filesOnly === 'ready' && !fallbackAfterRefusal)) {
      return { refused: { kind: 'failed', reason: 'The saved checkpoint changed.' } };
    }
    // Only the live disk is opened. Never pass a restore generation into the fresh engine.
    return { preserveGeneration: generation };
  }
  if (mode === 'fresh') {
    return isColdInstall ? {} : { refused: { kind: 'failed', reason: 'The environment already exists.' } };
  }
  switch (checkpoint.status) {
    case 'none':
      return { refused: { kind: 'fresh-no-checkpoint', reason: 'No saved checkpoint is available.' } };
    case 'damaged':
      return { refused: { kind: 'failed', reason: checkpoint.reason } };
    case 'incompatible':
      return { refused: { kind: 'incompatible', generation: checkpoint.generation, reason: checkpoint.reason } };
    case 'disk-newer':
      return {
        refused: {
          kind: 'conflict-disk-newer',
          generation: checkpoint.generation,
          savedAt: checkpoint.savedAt,
          reason: checkpoint.reason,
        },
      };
    case 'ready':
      if (expectedGeneration !== undefined && checkpoint.generation !== expectedGeneration) {
        return { refused: { kind: 'failed', reason: 'The saved checkpoint changed.' } };
      }
      return { expectedGeneration: checkpoint.generation };
  }
}

/** A failed close note must not replace the startup error or prevent a response to waiting views. */
export function stopAfterFailedStart(engine: { stop(): void }, cause: unknown): void {
  try {
    engine.stop();
  } catch (cleanupError) {
    console.error('Engine startup and cleanup failed', cause, cleanupError);
  }
}

/** A refused restore can return an outcome without a live engine. */
export function startupOutcome(mode: StartMode, expected: number | undefined, outcome: CheckpointOutcome): CheckpointOutcome {
  if (outcome.kind === 'resumed') {
    if (mode !== 'resume' || !Number.isSafeInteger(outcome.generation) || outcome.generation < 1 ||
        (expected !== undefined && expected !== outcome.generation)) {
      return { kind: 'failed', reason: 'The restored checkpoint does not match the requested generation.' };
    }
    if (!Array.isArray(outcome.lostRuns) || outcome.lostRuns.length !== 0) {
      return { kind: 'failed', reason: 'Some programs could not resume.' };
    }
  } else if (mode === 'resume' && outcome.kind === 'fresh-cold') {
    return { kind: 'failed', reason: 'No checkpoint was restored.' };
  }
  return outcome;
}

export function isLiveOutcome(mode: StartMode, outcome: CheckpointOutcome): boolean {
  return mode === 'resume' ? outcome.kind === 'resumed' : outcome.kind === 'fresh-cold' || outcome.kind === 'fresh-no-checkpoint';
}
