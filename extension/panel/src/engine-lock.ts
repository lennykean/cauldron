import { markExplicitStop } from '../../../core/web/probe.ts';
import { ENGINE, isWaiting } from '../../../editor/web/everything-coming.ts';
import { FOLDER, RESTORE_BUSY, RESTORE_NEEDS_EDITOR, RESTORE_UNAVAILABLE } from './environment.ts';

export class RestoreBlocked extends Error {}

export function restoreUnavailable(cause: unknown): never {
  throw new RestoreBlocked(RESTORE_UNAVAILABLE, { cause });
}

/**
 * The background check can go stale before the offscreen document starts. Views can join
 * the same start, but a backup needs exclusive ownership. Once running, the machine keeps
 * its own folder lock.
 */
export function outsideRestore<T>(action: () => Promise<T>): Promise<T> {
  return navigator.locks.request(ENGINE, { mode: 'shared', ifAvailable: true }, async lock => {
    if (!lock) throw new RestoreBlocked(RESTORE_BUSY);
    if (await isWaiting().catch(restoreUnavailable)) throw new RestoreBlocked(RESTORE_NEEDS_EDITOR);
    return action();
  });
}

/** With no live engine, Stop still writes a marker in the machine's folder. */
export const markStopUnderLock = (stopped: boolean): Promise<void> =>
  outsideRestore(() => navigator.locks.request(`cauldron-folder:${FOLDER}`, () => markExplicitStop(FOLDER, stopped)));
