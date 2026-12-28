// What a view knows again when it comes back, for views where several parts remember something of their own.

import { useCallback, useState } from 'react';
import type { Host } from '../host/host.ts';

export type Memory<T> = readonly [remembered: Partial<T>, remember: (change: Partial<T>) => void];

/** `state` is what the view has remembered the last time. */
export function useMemory<T extends object>(host: Host, state: unknown): Memory<T> {
  const [remembered, set] = useState<Partial<T>>(() => (typeof state === 'object' && state !== null ? state : {}));
  // Two parts can do this at the same time, and none may forget what the other one has said.
  const [latest] = useState(() => ({ all: remembered }));
  const remember = useCallback(
    (change: Partial<T>) => {
      latest.all = { ...latest.all, ...change };
      set(latest.all);
      host.remember(latest.all);
    },
    [host, latest],
  );
  return [remembered, remember];
}
