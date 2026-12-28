// What ran at a moment, next to what runs now.

import type { ContainerSummary, MomentDetails } from '@cauldron/api-client';
import { nameOf } from '@cauldron/shared';
import { groupByProject, projectOf, serviceName } from '../../model/projects.ts';
import { plural } from '../../model/format.ts';
import { isRunning, statusOf, type DockerStatus } from '../../model/status.ts';

/** One container at one time. */
export interface Side {
  status: DockerStatus;
  words: string;
}

export interface Pair {
  id: string;
  name: string;
  /** Undefined if there was no such container. */
  then: Side | undefined;
  now: Side | undefined;
  isDifferent: boolean;
}

export interface Comparison {
  /** The containers of each project. Those without one come last. */
  groups: { project: string | undefined; pairs: Pair[] }[];
  /** Only those that are there at one of the two times. */
  volumes: { name: string; then: boolean }[];
  containers: number;
  different: number;
  /** What going back would do to the containers: `5 would be gone, 1 would come back`. */
  effect: string;
}

type Past = Pick<MomentDetails, 'containers' | 'volumes'> & Partial<Pick<MomentDetails, 'cause'>>;
type Present = { containers: readonly ContainerSummary[]; volumes: readonly { Name: string }[] };

/** Containers belong together by name, because one that was made again has another ID. */
export function compare(then: Past, now: Present): Comparison {
  const [before, after] = [then.containers, now.containers].map((all) => new Map(all.map((container) => [nameOf(container), container])));
  const all = [...now.containers, ...then.containers.filter((container) => !after!.has(nameOf(container)))];
  const groups = groupByProject(all).map(({ project, members }) => ({ project, pairs: members.map((member) => pairOf(member, before!.get(nameOf(member)), after!.get(nameOf(member)))) }));
  const pairs = groups.flatMap(({ pairs }) => pairs);
  const names = new Set(now.volumes.map(({ Name }) => Name));
  return {
    groups,
    volumes: [...then.volumes.filter((name) => !names.has(name)).map((name) => ({ name, then: true })), ...[...names].filter((name) => !then.volumes.includes(name)).map((name) => ({ name, then: false }))],
    containers: pairs.length,
    different: pairs.filter(({ isDifferent }) => isDifferent).length,
    effect: effectOf(pairs.filter(({ isDifferent }) => isDifferent), then.cause === 'file'),
  };
}

function effectOf(pairs: Pair[], isFromFile: boolean): string {
  const runs = (side: Side | undefined) => side !== undefined && isRunning(side.status);
  const effects = Map.groupBy(pairs, ({ then, now }): string => (!then ? 'be gone' : !now ? 'come back' : runs(then) === runs(now) ? 'change' : runs(then) ? 'run again' : 'stop'));
  const parts = ['come back', 'run again', 'change', 'stop', 'be gone'].flatMap((effect) => (effects.has(effect) ? [{ effect, count: effects.get(effect)!.length }] : []));
  // What is in a file has perhaps never been here.
  return parts.map(({ effect, count }, i) => `${i === 0 ? plural(count, 'container') : count} would ${isFromFile && effect === 'come back' ? 'be added' : effect}`).join(', ');
}

function pairOf(container: ContainerSummary, then: ContainerSummary | undefined, now: ContainerSummary | undefined): Pair {
  const [before, after] = [then && sideOf(then), now && sideOf(now)];
  // Somebody has made it again, perhaps from a newer image.
  if (after && then && now && then.Id !== now.Id) after.words = then.Image === now.Image ? 'Recreated' : `Recreated from ${now.Image}`;
  return { id: container.Id, name: projectOf(container) ? serviceName(container) : nameOf(container), then: before, now: after, isDifferent: before?.words !== after?.words };
}

function sideOf(container: ContainerSummary): Side {
  const status = statusOf(container);
  // As in `docker ps`, without the time.
  const [exited] = /^Exited \([1-9]\d*\)/.exec(container.Status) ?? [];
  return { status, words: exited ?? WORDS[status] };
}

/** Whether a health check has already said something is no difference that matters here. */
const WORDS: Record<DockerStatus, string> = { running: 'Running', checked: 'Running', healthy: 'Running', unhealthy: 'Unhealthy', paused: 'Paused', again: 'Restarting', starting: 'Starting', stopping: 'Stopping', restarting: 'Restarting', created: 'Created', exited: 'Exited', failed: 'Exited', removing: 'Removing' };
