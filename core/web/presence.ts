/**
 * Notices when the other end of a `MessagePort` is gone, in a browser.
 *
 * Chrome does not tell, not even when somebody closes the port. But it releases all locks of a page
 * or a worker that ends, for whatever reason. So for each connection, both sides hold a lock, and
 * each one waits for the other's.
 */

export type Side = 'client' | 'engine';

const lockOf = (connection: string, side: Side): string => `${connection}-${side}`;

/** Takes one side. It is free again when this page or worker ends, or after a call of the result. */
export function appear(connection: string, side: Side): Promise<() => void> {
  return new Promise((resolve, reject) => {
    const { promise: released, resolve: release } = Promise.withResolvers<void>();
    const held = () => {
      resolve(release);
      return released;
    };
    navigator.locks.request(lockOf(connection, side), held).catch(reject);
  });
}

export async function isThere(connection: string, side: Side): Promise<boolean> {
  const { held = [] } = await navigator.locks.query();
  return held.some(({ name }) => name === lockOf(connection, side));
}

/** Calls `action` once when nobody has this side any more. */
export function whenGone(connection: string, side: Side, action: () => void): void {
  void navigator.locks.request(lockOf(connection, side), action);
}
