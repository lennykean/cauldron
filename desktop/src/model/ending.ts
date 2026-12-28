import type { ContainerSummary } from '@cauldron/api-client';
import { aroundOf, insideOf, losesSomething, nameOf, NOTHING_UNSAVED, type Clients, type Ending, type Unsaved, type WorkPlace } from '@cauldron/shared';
import type { Project } from './items.ts';
import { isIn, projectOf } from './projects.ts';

type Ask = (place: WorkPlace, save: boolean) => Promise<Unsaved | undefined>;

export interface EndingWish {
  name: string;
  act: 'stop' | 'restart';
  containers: ContainerSummary[];
  isTerminal?: boolean;
  /** A named operation can reach different containers by the time someone confirms. */
  current?(all: readonly ContainerSummary[]): ContainerSummary[];
}

export interface EndingQuestion {
  ending: Ending;
  problem?: string;
  answer(saves: boolean): Promise<EndingQuestion | undefined>;
}

export const isActive = ({ State }: ContainerSummary) => State === 'running' || State === 'paused' || State === 'restarting';

export function projectStop({ name, environment, items }: Project): EndingWish {
  const containers = items.flatMap(({ container }) => container && isActive(container) ? container : []);
  const belongs = (container: ContainerSummary) => environment
    ? isIn(container, name) || container.Labels?.['cauldron.environment'] === name || projectOf(container) === (environment.project ?? name)
    : projectOf(container) === name;
  return { name, act: 'stop', containers, current: (all) => all.filter((container) => isActive(container) && belongs(container)) };
}

/** Both Access and a port conflict can outlive the container named in the message. */
export function otherStop(all: readonly ContainerSummary[], name: string, owner: { project: string } | { port: string }): EndingWish | undefined {
  const matches = (container: ContainerSummary) => {
    if (nameOf(container) !== name || !isActive(container)) return false;
    if ('project' in owner) return container.Labels?.['cauldron.project'] === owner.project;
    return container.Ports?.some(({ PublicPort }) => String(PublicPort) === owner.port);
  };
  const current = (containers: readonly ContainerSummary[]) => containers.filter(matches);
  const found = current(all);
  if (found.length !== 1) return undefined;
  return { act: 'stop', ...aroundOf(found[0]!), containers: found, current };
}

export async function beforeEnding(clients: Clients, { containers, current, ...wish }: EndingWish, ask: Ask, act: () => void, signal: AbortSignal): Promise<EndingQuestion | undefined> {
  const editors = editorsOf(containers, ask);
  const ids = new Set(containers.map(({ Id }) => Id));
  const [inside, unsaved] = await Promise.all([insideOf(clients, [...ids]), wish.act === 'restart' ? NOTHING_UNSAVED : editors(false)]);
  if (signal.aborted) return;
  if (!unsaved) throw new Error('Cannot check unsaved files.');
  const ending: Ending = { ...wish, inside, unsaved };
  const answer = async (saves: boolean): Promise<EndingQuestion | undefined> => {
    if (signal.aborted) return;
    if (saves) {
      const left = await editors(true);
      if (signal.aborted) return;
      if (!left || left.files.length || left.silent) {
        const problem = !left || left.silent ? 'Save not confirmed.' : 'Save failed.';
        return { ending: { ...ending, unsaved: left ?? unsaved }, answer, problem };
      }
    }
    if (current) {
      const now = current(await clients.docker.containers.list({ all: true, signal }));
      const found = new Set(now.map(({ Id }) => Id));
      if (found.size !== ids.size || !ids.isSubsetOf(found)) throw new Error(`Containers changed for ${wish.name}.`);
    }
    if (!signal.aborted) act();
  };
  return losesSomething(ending) ? { ending, answer } : answer(false);
}

/** Save checks the same places again, including editors that were clean when Stop was pressed. */
export function editorsOf(containers: readonly ContainerSummary[], ask: Ask) {
  const places = new Map<string, WorkPlace>();
  for (const container of containers) {
    const { place } = aroundOf(container);
    if (place) places.set(place.isEnvironment ? `project:${place.name}` : `container:${container.Id}`, place);
  }
  // A window opened in one service cannot confirm a save for a window that closed in another.
  const expected = new Map<WorkPlace, number>();
  return async (save: boolean): Promise<Unsaved | undefined> => {
    const answers = await Promise.all([...places.values()].map(async (place) => {
      const answer = await ask(place, save);
      if (!answer || answer.windows < (expected.get(place) ?? 0)) return undefined;
      expected.set(place, answer.windows);
      return answer;
    }));
    const all: Unsaved = { windows: 0, silent: 0, files: [] };
    for (const answer of answers) {
      if (!answer) return undefined;
      all.windows += answer.windows;
      all.silent += answer.silent;
      all.files.push(...answer.files);
    }
    return all;
  };
}
