// Asks the engine what a Compose file would start, again after each change.

import type { EnvironmentLook } from '@cauldron/api-client';
import { messageOf } from '@cauldron/shared';
import { useEffect, useState } from 'react';
import { useEngine, useProjects } from './engine.ts';
import { pathIn } from './project-page.ts';
import { textsOf, type Stack, type Texts } from './stack.ts';

export interface StackLook {
  look?: EnvironmentLook;
  texts: Texts;
  /** The engine could not be asked. */
  error?: string;
}

/** Somebody could still be typing. */
const PAUSE = 250;

/** The last answer stays until there is a new one. `turn` is another number whenever files of a project have changed. */
export function useStackLook({ items, project, isPasted }: Stack, turn: number): StackLook {
  const { cauldron } = useEngine();
  const environment = useProjects()?.projects.find(({ name }) => name === project)?.environment;
  const volume = environment?.volume;
  const volumePath = environment?.volumePath ?? '/';
  const [found, setFound] = useState<StackLook>({ texts: {} });
  useEffect(() => {
    const stopped = new AbortController();
    const { signal } = stopped;
    const ask = async () => {
      try {
        if (project === undefined) {
          const texts = await textsOf(items);
          const look = await cauldron.environments.look({ files: { ...texts } }, { signal });
          return setFound({ look, texts });
        }
        if (!volume) return;
        const look = await cauldron.environments.look({ name: project }, { signal });
        const place = { volume };
        const names = await cauldron.files.list(place, pathIn({ volumePath }, ''), { signal });
        const texts = await Promise.all(names.filter(({ type }) => type === 'file').map(async ({ name }) => [name, name === look.file || name.startsWith('.env') ? new TextDecoder().decode(await cauldron.files.read(place, pathIn({ volumePath }, name), { signal })) : null] as const));
        if (!signal.aborted) setFound({ look, texts: Object.fromEntries(texts) });
      } catch (error) {
        if (!signal.aborted) setFound((before) => ({ ...before, error: messageOf(error) }));
      }
    };
    const timer = setTimeout(() => void ask(), isPasted ? PAUSE : 0);
    return () => {
      clearTimeout(timer);
      stopped.abort();
    };
  }, [cauldron, items, project, volume, volumePath, isPasted, turn]);
  return found;
}
