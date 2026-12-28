/**
 * Pre-startup durable state probe for Cauldron environments.
 *
 * Works identically in standalone pages, SharedWorkers, offscreen documents, Chrome MV3 service
 * workers (via `#platform` OPFS), and Node (via `#platform` fs), with ZERO WASM, ZERO worker,
 * ZERO container startup, and ZERO directory/store creation.
 *
 * All checkpoint commit/manifest/payload/build/disk verification delegates solely to the single
 * read-only machine probe (`machine/src/machine.ts` `probeCheckpoint`) — one definition of format,
 * build identity, and compatible status.
 */

import { platform } from '#platform';
import type { Folder } from '../../machine/src/images/host.ts';
import { probeCheckpoint as defaultProbeCheckpoint, type CheckpointProbe } from '../../machine/src/machine.ts';
import { engineBuild } from './engine-build.ts';

export type { CheckpointProbe };

export const ENGINE_CHECKPOINT_FORMAT_VERSION = 1;

/** File marker inside `<folder>` set only on explicit Stop (e.g. `everything.html#stop`). */
export const EXPLICIT_STOP_MARKER = 'stopped';

const JOURNAL_FILES = ['engine-0', 'engine-1'] as const;

export interface DurableProbe {
  /**
   * A machine folder can hold user files even when both engine journals are missing.
   * None of the machine folder, engine journals or Stop marker may exist on a cold install.
   */
  isColdInstall: boolean;
  /** True when the last shutdown was an explicit Stop rather than Suspend or unannounced quit. */
  explicitlyStopped: boolean;
  checkpoint: CheckpointProbe;
}

export interface ProbeOptions {
  /**
   * Read-only machine checkpoint probe. Defaults directly to `probeCheckpoint` from
   * `machine/src/machine.ts`; overridable for isolated fault-injection unit tests.
   */
  probeCheckpoint?: (
    machineFolder: Folder,
    options: { engineFormatVersion: number; engineBuild?: string; base?: string; verifyPayload?: boolean },
  ) => Promise<CheckpointProbe>;
  /** Optional engine build/wasm digest bound into `BuildIdentity`. */
  engineBuild?: string;
  /** Optional base URL for computing machine wasm build digests. */
  base?: string;
  /** Verify chunked payload digests in addition to commit, manifest, build, and disk stamp. */
  verifyPayload?: boolean;
}

/**
 * Inspects durable engine and checkpoint state for `folder` without launching WASM, workers,
 * or containers, and without creating any directories or stores.
 */
export async function probeDurableState(folder: string, options: ProbeOptions = {}): Promise<DurableProbe> {
  const root = await platform.probeFolder(folder);
  if (!root) {
    return { isColdInstall: true, explicitlyStopped: false, checkpoint: { status: 'none' } };
  }
  const [hasJournal0, hasJournal1, explicitlyStopped, machineFolder] = await Promise.all([
    root.hasFile(JOURNAL_FILES[0]),
    root.hasFile(JOURNAL_FILES[1]),
    root.hasFile(EXPLICIT_STOP_MARKER),
    root.subFolder('machine'),
  ]);
  const hasJournal = hasJournal0 || hasJournal1;
  const runMachineProbe = options.probeCheckpoint ?? defaultProbeCheckpoint;
  const checkpoint: CheckpointProbe =
    machineFolder !== null
      ? await runMachineProbe(machineFolder, {
          engineFormatVersion: ENGINE_CHECKPOINT_FORMAT_VERSION,
          engineBuild: options.engineBuild ?? (options.probeCheckpoint ? undefined : await engineBuild()),
          base: options.base,
          verifyPayload: options.verifyPayload ?? true,
        })
      : { status: 'none' };
  return {
    isColdInstall: !hasJournal && machineFolder === null && !explicitlyStopped,
    explicitlyStopped,
    checkpoint,
  };
}

/**
 * Persists or clears the explicit-stop marker (`<folder>/stopped`) so pre-startup probes
 * distinguish an intentional Stop from a suspended or returning environment.
 *
 * Clearing preserves all non-absence errors, refuses non-file entries, and confirms the marker is
 * actually gone before resolving.
 */
export function markExplicitStop(folder: string, stopped: boolean): Promise<void> {
  return platform.markExplicitStop(folder, EXPLICIT_STOP_MARKER, stopped);
}
