// The rows that somebody has ticked, to do something with all of them at once.

import { useEffect, useMemo, useRef, useState } from 'react';
import type { Entry } from '../../model/entries.ts';

/** What a row can do. It asks below itself first if something would end that somebody has started by hand. */
export type RowControl = (what: 'start' | 'stop' | 'restart') => void;

export interface Picks {
  has(id: string): boolean;
  set(ids: readonly string[], isPicked: boolean): void;
  clear(): void;
  /** Each row says how it is controlled, because it knows best what belongs to that. */
  offer(id: string, control: RowControl | undefined): void;
  controlOf(id: string): RowControl | undefined;
}

export function usePicks(all: readonly string[]): Picks {
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set());
  const controls = useRef(new Map<string, RowControl>());
  // The next one with the same name is another one, and nobody has ticked it.
  const there = all.join('\n');
  useEffect(() => {
    const ids = new Set(there.split('\n'));
    setPicked((picked) => ([...picked].every((id) => ids.has(id)) ? picked : new Set([...picked].filter((id) => ids.has(id)))));
  }, [there]);
  return useMemo(
    () => ({
      has: (id) => picked.has(id),
      set: (ids, isPicked) =>
        setPicked((picked) => {
          const next = new Set(picked);
          for (const id of ids) isPicked ? next.add(id) : next.delete(id);
          return next;
        }),
      clear: () => setPicked(new Set()),
      offer: (id, control) => void (control ? controls.current.set(id, control) : controls.current.delete(id)),
      controlOf: (id) => controls.current.get(id),
    }),
    [picked],
  );
}

/** Tells `picks` what a row can do, as long as the row is there. */
export function useOffer(picks: Picks | undefined, id: string, control: RowControl): void {
  useEffect(() => {
    picks?.offer(id, control);
    return () => picks?.offer(id, undefined);
  });
}

/** One that is still being made can only be cancelled. */
export const isPickable = (entry: Entry): boolean => (entry.project ? entry.project.items.some(({ container }) => container) : !!entry.item.container);

export const containersOf = (entry: Entry) => (entry.project ? entry.project.items : [entry.item]).flatMap(({ container }) => container ?? []);
