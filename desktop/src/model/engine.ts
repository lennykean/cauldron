// The connection to the engine, and what follows it. Every view has its own.

import { CauldronClient, DockerClient, type Connection, type Environment, type MachinePull } from '@cauldron/api-client';
import { DockerStore, type Snapshot } from '@cauldron/shared';
import { createContext, useContext, useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { followOutside, type Outside } from './bridge.ts';
import { Cell } from './cell.ts';
import { followEnvironments, SetupFollower } from './environments.ts';
import { arrange, type Item, type Project } from './items.ts';
import { MachineRecorder, type Picture } from './machine.ts';
import { Operations } from './operations.ts';
import { followRuns, type RunsHere } from './runs.ts';
import { Timeline } from './timeline.ts';
import { useCell } from './use-cell.ts';

export class Engine {
  readonly docker: DockerClient;
  readonly cauldron: CauldronClient;
  readonly #followed = new Map<Follow<unknown>, { value: unknown; users: number; stopped: AbortController }>();

  constructor(connection: Connection) {
    this.docker = new DockerClient(connection);
    this.cauldron = new CauldronClient(connection);
  }

  /**
   * Begins to follow something when somebody needs it, and ends with the last one who does. So a view
   * that only shows an image does not ask four times per second which processes there are.
   */
  hold<T>(follow: Follow<T>): { value: T; release: () => void } {
    let entry = this.#followed.get(follow);
    if (!entry) {
      const stopped = new AbortController();
      this.#followed.set(follow, (entry = { value: follow(this, stopped.signal), users: 0, stopped }));
    }
    const held = entry;
    held.users++;
    const release = () => {
      // When one component goes and another one comes, there is no need to begin again.
      setTimeout(() => {
        if (--held.users > 0) return;
        held.stopped.abort();
        this.#followed.delete(follow);
      }, 1000);
    };
    return { value: held.value as T, release };
  }
}

type Follow<T> = (engine: Engine, signal: AbortSignal) => T;

const lists: Follow<DockerStore> = ({ docker }, signal) => {
  const store = new DockerStore(docker, ['container', 'image', 'network', 'volume']);
  signal.addEventListener('abort', () => store.close());
  return store;
};

export const recorder: Follow<MachineRecorder> = ({ cauldron }, signal) => {
  const recorder = new MachineRecorder();
  void recorder.follow(cauldron, signal);
  return recorder;
};

const timeline: Follow<Timeline> = ({ cauldron, docker }, signal) => {
  const timeline = new Timeline(cauldron, docker);
  void timeline.follow(signal);
  return timeline;
};

const operations: Follow<Operations> = ({ cauldron }, signal) => new Operations(cauldron, signal);

const environments: Follow<Cell<readonly Environment[] | undefined>> = ({ cauldron }, signal) => {
  const all = new Cell<readonly Environment[] | undefined>(undefined);
  void followEnvironments(cauldron, all, signal);
  return all;
};

const runs: Follow<Cell<RunsHere | undefined>> = ({ cauldron }, signal) => {
  const all = new Cell<RunsHere | undefined>(undefined);
  void followRuns(cauldron, all, signal);
  return all;
};

const outside: Follow<Cell<Outside>> = ({ cauldron }, signal) => {
  const outside = new Cell<Outside>(undefined);
  void followOutside(cauldron, outside, signal);
  return outside;
};

export const EngineContext = createContext<Engine | undefined>(undefined);

export function useEngine(): Engine {
  const engine = useContext(EngineContext);
  if (!engine) throw new Error('This component needs an engine');
  return engine;
}

function useHeld<T>(follow: Follow<T>): T {
  const engine = useEngine();
  const [value] = useState(() => {
    const { value, release } = engine.hold(follow);
    release();
    return value;
  });
  useEffect(() => engine.hold(follow).release, [engine, follow]);
  return value;
}

/** All containers, images, networks and volumes, always as they are now. */
export function useLists(): Snapshot {
  const store = useHeld(lists);
  return useSyncExternalStore(store.subscribe, store.getSnapshot);
}

export const useRecorder = (): MachineRecorder => useHeld(recorder);
export const useTimeline = (): Timeline => useHeld(timeline);
export const useOperations = (): Operations => useHeld(operations);
/** Undefined until the engine has said which containers there are, and in which of them somebody works. */
export function useProjects(): { projects: Project[]; others: Item[] } | undefined {
  const { containers, known } = useLists();
  const all = useCell(useHeld(environments));
  const runs = useRuns();
  const isKnown = known.has('container');
  // As text, so that lists are only drawn again when it changes.
  const pulls = useMachine((picture) => picture?.machine.pulls && JSON.stringify(picture.machine.pulls));
  return useMemo(() => (isKnown && all && runs ? arrange(containers, all, runs, pulls ? (JSON.parse(pulls) as MachinePull[]) : []) : undefined), [isKnown, containers, all, runs, pulls]);
}

/** Undefined until the engine has said which containers are on their way. */
export const useRuns = (): RunsHere | undefined => useCell(useHeld(runs));

/** What happens to a project now, or what has happened last. Begins again with the next operation. */
export function useSetup({ operation }: Pick<Environment, 'operation'>): SetupFollower | undefined {
  const { cauldron } = useEngine();
  const id = operation?.id;
  const follower = useMemo(() => (operation ? new SetupFollower(operation) : undefined), [id]);
  useEffect(() => {
    const stopped = new AbortController();
    void follower?.follow(cauldron, stopped.signal);
    return () => stopped.abort();
  }, [cauldron, follower]);
  return follower;
}

/** Whether cauldron-bridge is on, and what containers cannot reach. */
export const useOutside = (): Outside => useCell(useHeld(outside));

/**
 * Follows one thing from the machine's data. `choose` returns a number or a text, so that nothing is
 * drawn again while it stays the same. `calm` changes once per second, and `latest` four times.
 */
export function useMachine<T extends string | number | boolean | undefined>(choose: (picture: Picture | undefined) => T, pace: 'calm' | 'latest' = 'calm'): T {
  const cell: Cell<Picture | undefined> = useRecorder()[pace];
  return useSyncExternalStore(cell.subscribe, () => choose(cell.get()));
}
