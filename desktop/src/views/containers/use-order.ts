import { useRef, useState } from 'react';
import { useRecorder } from '../../model/engine.ts';
import { bestFirst, inOrder, needsSomebody, type Entry } from '../../model/entries.ts';
import type { Project } from '../../model/items.ts';

/**
 * Which projects show their containers: the one of this window, and those with trouble. Whatever has opened by itself
 * stays open when its trouble is over, until somebody closes it.
 */
export function useFolds(place: string | undefined): { isOpen(project: Project): boolean; set(name: string, isOpen: boolean): void } {
  const [chosen, setChosen] = useState<ReadonlyMap<string, boolean>>(new Map());
  const opened = useRef(new Set<string>());
  return {
    isOpen(project) {
      if (project.name === place || needsSomebody(project)) opened.current.add(project.name);
      return chosen.get(project.name) ?? opened.current.has(project.name);
    },
    set: (name, isOpen) => setChosen((all) => new Map(all).set(name, isOpen)),
  };
}

export type SortBy = 'name' | 'cpu' | 'memory' | 'processes';

/**
 * Nothing changes its place by itself. Sorting is something that somebody does once, and then it stays like that. While
 * `text` leaves out a part of them, the best match is first.
 */
export function useOrder(entries: Entry[], place: string | undefined, text: string): { entries: Entry[]; sort(by: SortBy): void } {
  const recorder = useRecorder();
  const [, draw] = useState(0);
  const order = useRef<readonly string[]>([]);
  const ordered = inOrder(entries, order.current, place);
  const isWhole = !text.trim();
  // What cannot be seen keeps its place.
  if (isWhole) order.current = ordered.map(({ id }) => id);
  return {
    entries: isWhole ? ordered : bestFirst(ordered, text),
    sort(by) {
      const used = recorder.calm.get()?.containers;
      const valueOf = (entry: Entry) => {
        if (by === 'name') return 0;
        return (entry.project ? entry.project.items : [entry.item]).reduce((sum, { container }) => sum + (used?.get(container?.Id ?? '')?.[by] ?? 0), 0);
      };
      const nameOf = (entry: Entry) => (entry.project ? entry.id : entry.item.name);
      order.current = ordered.toSorted((a, b) => valueOf(b) - valueOf(a) || nameOf(a).localeCompare(nameOf(b), 'en', { numeric: true })).map(({ id }) => id);
      draw((count) => count + 1);
    },
  };
}
