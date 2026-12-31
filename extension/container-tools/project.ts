// A project, from the moment that somebody wants to see it until its container runs. The engine does the work:
// see extension/api-client/src/environment-types.ts.

import { openedIn, type CauldronClient, type Environment } from '@cauldron/api-client';

/** These end with a container that somebody can work in. */
const STARTS = ['create', 'open', 'rebuild'];

/** In milliseconds. Between the end and the start of a container, nobody can tell a restart from a stop. */
export const RESTART = 700;

/** Somebody has removed the project, or stopped it before it was there. */
export class ProjectRemoved extends Error {
  /** It only has another name. */
  readonly now: string | undefined;

  constructor(name: string, now?: string) {
    super(`${name} ${now ? `is called ${now} now` : 'was removed'}`);
    this.now = now;
  }
}

/** What goes on with a project that cannot be seen yet: `is made: downloading python:3.13`. `hasFailed` if nothing goes on. */
export type Tell = (text: string, hasFailed: boolean) => void;

/**
 * Waits until there is something to see, for example while a repository is cloned. With `tell` also after that has
 * failed, because somebody can correct the address or log in.
 */
export async function filesOf(cauldron: CauldronClient, name: string, { signal, tell }: { signal?: AbortSignal; tell?: Tell } = {}): Promise<Environment> {
  for await (const project of versionsOf(cauldron, name, signal)) {
    if (project.volume || project.container) return project;
    const { operation, text } = project;
    const goesOn = operation?.ended === null;
    const reason = operation?.error ?? `${name} has no files`;
    if (!goesOn && !tell) throw new Error(reason);
    tell?.(goesOn ? (text ?? '') : reason, !goesOn);
  }
  throw new Error('Cauldron has ended');
}

/**
 * Waits until its container runs, and starts nothing: only people do that. Fails if it is off. If it has never run or
 * has failed, the page of the project has buttons for it, and `onProblem` says why it takes longer.
 */
export async function whenItRuns(cauldron: CauldronClient, name: string, onProblem: (reason: string) => void, signal?: AbortSignal): Promise<Environment> {
  const isOff = new AbortController();
  let patience: ReturnType<typeof setTimeout> | undefined;
  try {
    return await untilItRuns(AbortSignal.any([isOff.signal, ...(signal ? [signal] : [])]));
  } catch (error) {
    isOff.signal.throwIfAborted();
    throw error;
  } finally {
    clearTimeout(patience);
  }

  async function untilItRuns(signal: AbortSignal): Promise<Environment> {
    for await (const project of versionsOf(cauldron, name, signal)) {
      const { container, state, operation, off } = project;
      const goesOn = operation?.ended === null;
      clearTimeout(patience);
      if (off) {
        patience = setTimeout(() => isOff.abort(new Error(`${name} is off. Start it first.`)), RESTART);
        continue;
      }
      if (!goesOn && container && state === 'running') return project;
      if (!goesOn || !STARTS.includes(operation.command)) {
        if (operation?.error) onProblem(operation.error);
        continue;
      }
      try {
        return await openedIn(await cauldron.environments.follow(operation.id, { signal }));
      } catch (error) {
        signal.throwIfAborted();
        onProblem((error as Error).message);
      }
    }
    throw new Error('Cauldron has ended');
  }
}

/** Waits until its container runs, and starts nothing. This is for whoever was in there when somebody stopped it. */
export async function whenStarted(cauldron: CauldronClient, name: string, signal?: AbortSignal): Promise<void> {
  for await (const { container, state } of versionsOf(cauldron, name, signal)) if (container && state === 'running') return;
  throw new Error('Cauldron has ended');
}

/**
 * Waits until there is no project with this name any more, and returns its new one, if it has one. Until then,
 * `onChange` gets what is known about it. Fails when the engine is gone.
 */
export async function whenRemoved(cauldron: CauldronClient, name: string, onChange: (project: Environment) => void, signal?: AbortSignal): Promise<string | undefined> {
  try {
    for await (const project of versionsOf(cauldron, name, signal)) onChange(project);
  } catch (error) {
    if (error instanceof ProjectRemoved) return error.now;
    throw error;
  }
  throw new Error('Cauldron has ended');
}

/** What the engine says about it now, and after each change. */
async function* versionsOf(cauldron: CauldronClient, name: string, signal?: AbortSignal): AsyncGenerator<Environment> {
  let wasThere = false;
  for await (const environments of await cauldron.environments.followList({ signal })) {
    const project = environments.find((one) => one.name === name);
    const now = environments.find((one) => one.was === name)?.name;
    if (!project) throw wasThere || now ? new ProjectRemoved(name, now) : new Error(`There is no environment with the name ${name}`);
    wasThere = true;
    yield project;
  }
}
