// Runs something without a form: an image, a whole command, or what somebody has filled in.

import type { ContainerDetails } from '@cauldron/api-client';
import { useCallback, useEffect, useMemo, useRef } from 'react';
import { useHost } from '../host/host.ts';
import { useEngine, useLists, useRuns } from './engine.ts';
import { launch, type StartPlan } from './run-launch.ts';
import { readRunDefaults, withRunDefaults } from './run-defaults.ts';
import { isCommand } from './run-options.ts';
import { planOf, planOfCommand, type Around } from './run-plan.ts';

/** What a new container has to get along with, as far as this view knows it. */
export function useAround(details: ReadonlyMap<string, ContainerDetails>): Around {
  const { containers, volumes } = useLists();
  const runs = useRuns();
  return useMemo(() => ({ containers, details, runs: runs?.runs ?? [], volumes: volumes.map(({ Name }) => Name), asked: runs?.asked ?? {} }), [containers, details, volumes, runs]);
}

/** Without `plan`, it is what the image or the command says. Returns the name of the container, or nothing if it is in a terminal. */
export type Start = (image: string, options?: { plan?: StartPlan; signal?: AbortSignal }) => Promise<string | undefined>;

export function useStart(): Start {
  const host = useHost();
  const { cauldron, docker } = useEngine();
  const runs = useRuns();
  const latest = useRef(runs);
  useEffect(() => {
    latest.current = runs;
  }, [runs]);
  return useCallback(
    async (image, { plan, signal } = {}) => {
      /** Another view could have changed something a moment ago, and then the lists here do not have it yet. */
      const lookAround = async (): Promise<Around> => {
        const [containers, volumes, passwords] = await Promise.all([docker.containers.list({ all: true, signal }), docker.volumes.list({ signal }), cauldron.keptPasswords({ signal }).catch(() => ({}))]);
        const details = await Promise.all(containers.map(({ Id }) => docker.containers.inspect(Id, { signal }).catch(() => undefined)));
        return {
          containers,
          details: new Map(details.flatMap((each) => (each ? [[each.Id, each]] : []))),
          volumes: volumes.map(({ Name }) => Name),
          runs: latest.current?.runs ?? [],
          asked: latest.current?.asked ?? {},
          passwords,
        };
      };
      const quickRun = async () => {
        if (isCommand(image)) return planOfCommand(image, await lookAround());
        const [look, around, defaults] = await Promise.all([cauldron.runs.look(image, { signal }), lookAround(), readRunDefaults(cauldron, signal)]);
        return withRunDefaults(planOf(image, look, around), defaults);
      };
      // Customize already chose both lists. Never read defaults again on submission.
      const found: StartPlan = plan ?? (await quickRun());
      return launch({ docker, cauldron, host, lookAround }, found, !plan && isCommand(image) ? image : undefined, signal);
    },
    [host, cauldron, docker],
  );
}
