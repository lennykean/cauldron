// Containers of a project that are ready, but off. Nobody has to know what they need: wci starts that first.

import { messageOf } from '@cauldron/shared';
import { useCallback, useState } from 'react';
import { useHost } from '../host/host.ts';
import { useEngine } from './engine.ts';
import type { Item } from './items.ts';

export interface SpareControl {
  /** Until wci says itself what it does. */
  isStarting: boolean;
  /** Returns whether it runs now. */
  start(): Promise<boolean>;
}

export function useSpare({ name, project }: Pick<Item, 'name' | 'project'>): SpareControl {
  const { cauldron } = useEngine();
  const host = useHost();
  const [isStarting, setStarting] = useState(false);
  const start = useCallback(async () => {
    if (!project) return false;
    setStarting(true);
    try {
      for await (const event of await cauldron.environments.open(project, { containers: [name] })) {
        if (event.type === 'end' && event.error !== undefined) throw new Error(event.error);
        if (event.type === 'end') return event.code === 0;
      }
      return false;
    } catch (error) {
      host.do({ action: 'notify', kind: 'error', text: `Cannot start ${name}: ${messageOf(error)}` });
      return false;
    } finally {
      setStarting(false);
    }
  }, [cauldron, host, name, project]);
  return { isStarting, start };
}
