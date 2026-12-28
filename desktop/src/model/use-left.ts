// Data that an earlier project with the same name has left, before a new one runs. The engine says whether both come from
// the same place. The files of a folder have no address, so they have a mark: only the same files have the same one.

import type { LeftData } from '@cauldron/api-client';
import { useEffect, useState } from 'react';
import { useEngine, useProjects } from './engine.ts';
import type { Item } from './folder/folder.ts';
import { markOf } from './folder/mark.ts';
import type { Stack } from './stack.ts';

/** Another name does not change the files. */
const marks = new WeakMap<readonly Item[], Promise<string | undefined>>();
function markFor(items: readonly Item[]): Promise<string | undefined> {
  const mark = marks.get(items) ?? markOf(items).catch(() => undefined);
  marks.set(items, mark);
  return mark;
}

export interface Earlier {
  /** Null if there is nothing, and undefined until somebody knows. */
  left: LeftData | null | undefined;
  mark: string | undefined;
  /** Those that Cauldron has made up for this data. */
  passwords: Readonly<Record<string, string>>;
}

const UNKNOWN: Earlier = { left: undefined, mark: undefined, passwords: {} };

export function useLeft({ items, project, given }: Stack, name: string): Earlier {
  const { cauldron } = useEngine();
  const environment = useProjects()?.projects.find((one) => one.name === project)?.environment;
  const [found, setFound] = useState<Earlier & { of?: string }>(UNKNOWN);
  // The list of projects is new again and again, but this is the same.
  const source = environment && JSON.stringify(environment.source ?? {});
  useEffect(() => {
    if (!name || (project !== undefined && source === undefined)) return;
    const stopped = new AbortController();
    const ask = async () => {
      const mark = source === undefined ? await markFor(items) : undefined;
      const from = source === undefined ? { folder: given, ...(mark && { mark }) } : JSON.parse(source);
      // An older engine does not know this, and refuses to give anybody this data.
      const left = await cauldron.environments.left({ name, from }, { signal: stopped.signal }).catch(() => null);
      const kept = left ? await cauldron.keptPasswords({ signal: stopped.signal }).catch(() => ({})) : {};
      const passwords = Object.assign({}, ...(left?.volumes ?? []).map(({ name }) => kept[name as keyof typeof kept]));
      if (!stopped.signal.aborted) setFound({ left, mark, passwords, of: name });
    };
    void ask();
    return () => stopped.abort();
  }, [cauldron, items, project, source, given, name]);
  return found.of === name ? found : UNKNOWN;
}
