// What the list of containers does not say, for example since when they run, how they have ended, and
// under which names others find them.

import type { ContainerDetails, ContainerSummary } from '@cauldron/api-client';
import { useEffect, useRef, useState } from 'react';
import { useEngine, useLists } from './engine.ts';

/** By the ID of the container. The details follow a moment after the list has changed. */
export function useDetails(containers: readonly ContainerSummary[]): ReadonlyMap<string, ContainerDetails> {
  const { docker } = useEngine();
  const { starts, updates } = useLists();
  const [all, setAll] = useState<ReadonlyMap<string, ContainerDetails>>(new Map());
  const asked = useRef(new Map<string, string>());
  useEffect(() => {
    for (const { Id, State, NetworkSettings } of containers) {
      const version = `${State} ${starts.get(Id) ?? 0} ${updates.get(Id) ?? 0} ${Object.keys(NetworkSettings?.Networks ?? {})}`;
      if (asked.current.get(Id) === version) continue;
      asked.current.set(Id, version);
      docker.containers.inspect(Id).then(
        (details) => setAll((all) => new Map(all).set(Id, details)),
        // It is gone, and will not be in the next list.
        () => asked.current.delete(Id),
      );
    }
  }, [docker, containers, starts, updates]);
  return all;
}
