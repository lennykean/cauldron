// One container and what one can do with it.

import type { ContainerDetails, ContainerSummary } from '@cauldron/api-client';
import { messageOf, nameOf, startContainer } from '@cauldron/shared';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useHost } from '../host/host.ts';
import { composeText } from './compose-text.ts';
import { useEngine, useLists } from './engine.ts';
import { commandText, fromContainer } from './run-options.ts';

export interface OneContainer {
  /** The last that was known, also when it is gone. */
  summary: ContainerSummary | undefined;
  details: ContainerDetails | undefined;
  /** How often it has started since this view exists. */
  starts: number;
  gone: boolean;
}

const matches = (container: ContainerSummary, wanted: string) => nameOf(container) === wanted || (wanted.length > 6 && container.Id.startsWith(wanted));

/** `wanted` is a name or an ID. */
export function useContainer(wanted: string): OneContainer {
  const { docker } = useEngine();
  const lists = useLists();
  const last = useRef<ContainerSummary>(undefined);
  const now = lists.containers.find((container) => (last.current ? container.Id === last.current.Id : matches(container, wanted)));
  if (now) last.current = now;
  const summary = last.current;
  const [details, setDetails] = useState<ContainerDetails>();

  // The details have no events of their own. They are new whenever something in the list is.
  const version = now && JSON.stringify([now.Id, now.Names, now.State, healthOf(now), now.Ports, now.NetworkSettings, lists.starts.get(now.Id), lists.updates.get(now.Id)]);
  useEffect(() => {
    if (!now) return;
    const stopped = new AbortController();
    docker.containers.inspect(now.Id, { signal: stopped.signal }).then(setDetails, () => {
      // It has just been removed. The list will say so.
    });
    return () => stopped.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [docker, version]);

  return { summary, details, starts: (summary && lists.starts.get(summary.Id)) ?? 0, gone: lists.known.has('container') && !now };
}

const healthOf = ({ Status }: ContainerSummary) => /\((.+)\)$/.exec(Status)?.[1];

export type Doing = 'start' | 'stop' | 'restart' | 'kill' | 'pause' | 'unpause';

/** Changes a container, and says what goes on. Errors are shown by the editor. */
export function useControl(container: Pick<ContainerSummary, 'Id' | 'Names' | 'Labels'>) {
  const { docker, cauldron } = useEngine();
  const { Id, Names, Labels } = container;
  const host = useHost();
  const [doing, setDoing] = useState<Doing>();
  const run = useCallback(
    async (what: Exclude<Doing, 'pause' | 'unpause'>) => {
      setDoing(what);
      try {
        if (what === 'start') await startContainer({ docker, cauldron }, { Id, Labels });
        else await docker.containers[what](Id);
      } catch (error) {
        host.do({ action: 'notify', kind: 'error', text: `Cannot ${what} ${nameOf({ Id, Names })}: ${messageOf(error)}` });
      } finally {
        setDoing((now) => (now === what ? undefined : now));
      }
    },
    // The lists make new labels each time, and they never change.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [docker, cauldron, host, Id, Names],
  );
  /** The same container for a terminal, or for a project. */
  const copyAs = useCallback(
    async (what: 'command' | 'compose') => {
      try {
        const details = await docker.containers.inspect(Id);
        const options = fromContainer(details, await docker.images.inspect(details.Image).catch(() => undefined));
        const text = what === 'command' ? commandText(options, Infinity, 'docker') : composeText(options);
        if (!text) throw new Error('Unsupported stream settings');
        host.do({ action: 'copy', text });
      } catch (error) {
        host.do({ action: 'notify', kind: 'error', text: `Cannot copy ${nameOf({ Id, Names })}: ${messageOf(error)}` });
      }
    },
    [docker, host, Id, Names],
  );
  return { doing, run, copyAs };
}
