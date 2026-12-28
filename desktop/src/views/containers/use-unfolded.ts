import { useEffect, useRef, useState } from 'react';
import { statusOfItem, type Item } from '../../model/items.ts';

/** What has forgotten something ends in the first moments, and then the row asks for that instead. */
const SETTLED_AFTER = 2000;

export interface Unfolded {
  isOpen(item: Item): boolean;
  set(item: Item, isOpen: boolean): void;
  /** Somebody has just started it in this view, and waits for it. A question of it may take the keyboard, once. */
  isAwaited(item: Item): boolean;
  await(item: Item, isAwaited: boolean): void;
}

/**
 * Which containers without a project show how to get to them. A new one does that by itself as soon as it runs, once,
 * and one that has failed says why. `begun` is the name of one that this view has started: with an image that is here,
 * it can run before anybody has seen it on its way.
 */
export function useUnfolded(items: readonly Item[], begun: string | undefined): Unfolded {
  const [chosen, setChosen] = useState<ReadonlyMap<string, boolean>>(new Map());
  const latest = useRef(items);
  const made = useRef(new Set<string>());
  const awaited = useRef(new Set<string>());
  const timers = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  const set = (id: string, isOpen: boolean) => setChosen((all) => new Map(all).set(id, isOpen));
  useEffect(() => {
    latest.current = items;
    if (begun) {
      made.current.add(`/${begun}`);
      awaited.current.add(`/${begun}`);
    }
    const runs = (id: string) => latest.current.some((item) => item.id === id && !item.plan && item.container?.State === 'running');
    for (const { id, plan } of items) {
      if (plan) made.current.add(id);
      else if (made.current.has(id) && !timers.current.has(id) && runs(id)) timers.current.set(id, setTimeout(() => (timers.current.delete(id), runs(id) && (made.current.delete(id), set(id, true))), SETTLED_AFTER));
    }
  }, [items, begun]);
  useEffect(() => () => timers.current.forEach(clearTimeout), []);
  return {
    isOpen: (item) => chosen.get(item.id) ?? (statusOfItem(item) === 'failed'),
    set: ({ id }, isOpen) => set(id, isOpen),
    isAwaited: ({ id }) => id === `/${begun}` || awaited.current.has(id),
    await: ({ id }, isAwaited) => void (isAwaited ? awaited.current.add(id) : awaited.current.delete(id)),
  };
}
