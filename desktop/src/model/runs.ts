// Containers that somebody just wants to run, before they are in the list of containers.

import { isUnsupported, type CauldronClient, type Run, type Runs } from '@cauldron/api-client';
import { Cell } from './cell.ts';

const RETRY_AFTER = 1000;

export interface RunsHere extends Runs {
  /** A real Docker has no runs. */
  isSupported: boolean;
}

export const NO_RUNS: RunsHere = { isSupported: false, runs: [], endings: [], asked: {}, comingBack: [] };

export async function retryRun(runs: CauldronClient['runs'], run: Run): Promise<void> {
  const { name, lacks } = run.row;
  await runs.cancel(name);
  await runs.start({ name, platform: run.platform, settings: run.settings, asks: lacks, comesBack: run.comesBack });
}

/** Undefined until the engine has answered. */
export async function followRuns({ runs }: CauldronClient, all: Cell<RunsHere | undefined>, signal: AbortSignal): Promise<void> {
  while (!signal.aborted) {
    try {
      for await (const state of await runs.follow({ signal })) all.set({ ...state, isSupported: true });
    } catch (error) {
      if (isUnsupported(error)) return all.set(NO_RUNS);
    }
    if (!signal.aborted) await new Promise((resolve) => setTimeout(resolve, RETRY_AFTER));
  }
}
