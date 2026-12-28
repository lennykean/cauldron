// Removes what somebody has chosen: by its name, one after the other, and never anything else.

import { ApiError, isUnsupported, type ContainerSummary, type Environment, type EnvironmentEvent, type KeptThing, type ProjectChanges, type ProjectEvent, type SeenChanges, type Volume } from '@cauldron/api-client';
import { alsoRemoved, dataOf, insideOf, messageOf, removeContainer, removeData, wordsForData, wordsForInside, type Clients, type Data, type Inside } from '@cauldron/shared';
import { wordsForChanged } from './changed-here.ts';
import type { Engine } from './engine.ts';
import { plural } from './format.ts';
import { listed } from './items.ts';
import type { Row } from './space.ts';

/** What could not go. Without a text, something has begun to use it since. */
export interface Left {
  row: Row;
  text?: string;
}

/** `signal` stops before the next row. What has begun is finished. */
export async function removeRows(clients: Clients, rows: readonly Row[], signal: AbortSignal): Promise<Left[]> {
  const left: Left[] = [];
  for (const row of rows) {
    if (signal.aborted) break;
    try {
      const steps = row.things.filter(({ kind }) => kind === 'build').map(({ id }) => id);
      if (steps.length > 0) await clients.docker.removeBuildSteps(steps);
      for (const thing of row.things) await removeThing(clients, thing);
    } catch (error) {
      left.push({ row, ...(!(error instanceof ApiError && error.status === 409) && { text: messageOf(error) }) });
    }
  }
  return left;
}

async function removeThing({ docker, cauldron }: Clients, { kind, id, names, returns, isCache, neededBy, project }: KeptThing): Promise<void> {
  try {
    if (kind === 'image') {
      // By its ID, Docker refuses to remove an image that has several names.
      for (const name of names.length > 0 ? names : [id]) await docker.images.remove(name);
    } else if (isCache) {
      if (neededBy.length === 0 && !project) await docker.volumes.remove(id);
      // A container has it as a folder, and can go on without what is in there.
      else for (const { name } of await cauldron.files.list({ volume: id }, '/')) await cauldron.files.remove({ volume: id }, `/${name}`);
    } else if (kind === 'volume') {
      // Nobody was asked about this one, because it was empty.
      if (returns === 'byItself') await cauldron.removeVolume(id, { ifEmpty: true });
      else await docker.volumes.remove(id);
    } else if (kind === 'container') await docker.containers.remove(id);
    else if (kind === 'programs') await cauldron.forgetPrograms();
  } catch (error) {
    // Somebody else has removed it.
    if (!(error instanceof ApiError && error.status === 404)) throw error;
  }
}

/** Removes a project that somebody works in. The engine knows what belongs to it. */
export async function removeWorkedIn({ cauldron }: Clients, { name }: Environment, withData: boolean): Promise<void> {
  await finished(await cauldron.environments.rm(name, { volumes: withData }));
}

/** What somebody wants to remove: a container that belongs to no project, or a project that nobody works in. */
export interface Removed {
  name: string;
  container?: ContainerSummary;
  /** Without one, somebody has started the project with Compose in a terminal. */
  environment?: Environment;
}

export interface Found {
  data: Data;
  /** In its files and nowhere else. Undefined if nobody could find out. */
  changed: ProjectChanges | undefined;
  /** What somebody has started in it by hand, and runs. */
  inside: Inside[];
  /** True from the second question on so a program writing to a listed file still ends. */
  namesOnly?: boolean;
  /** Why the question is asked again, why a check failed, or what could not start again. */
  note?: string;
}

const NOTHING: ProjectChanges = { paths: [] };

/** Thrown when the engine refused to remove a project because its files changed or could not be checked. */
export class RemovalRefusedError extends Error {
  readonly reason: 'changed' | 'unknown';
  readonly changes: ProjectChanges | undefined;
  readonly restartErrors: readonly string[];
  constructor(reason: 'changed' | 'unknown', changes: ProjectChanges | undefined, message: string, restartErrors: readonly string[] = []) {
    super(message);
    this.name = 'RemovalRefusedError';
    this.reason = reason;
    this.changes = changes;
    this.restartErrors = restartErrors;
  }
}

/**
 * Docker can list the containers of a new project before the environment stream includes it.
 * Ask the engine directly so removal never treats a project as a plain Compose stack.
 */
export async function resolveRemoved(engine: Engine, removed: Removed): Promise<Removed> {
  if (removed.container || removed.environment) return removed;
  try {
    const environment = (await engine.cauldron.environments.list()).find((one) => one.name === removed.name);
    return environment ? { ...removed, environment } : removed;
  } catch (error) {
    if (isUnsupported(error)) return removed;
    throw error;
  }
}

/** Resolves several items at once with at most one `/environments` request. */
export async function resolveMany(engine: Engine, items: readonly Removed[]): Promise<Removed[]> {
  if (!items.some((item) => !item.container && !item.environment)) return [...items];
  let environments: readonly Environment[] = [];
  try {
    environments = await engine.cauldron.environments.list();
  } catch (error) {
    if (!isUnsupported(error)) throw error;
  }
  const byName = new Map(environments.map((environment) => [environment.name, environment]));
  return items.map((item) => {
    if (item.container || item.environment) return item;
    const environment = byName.get(item.name);
    return environment ? { ...item, environment } : item;
  });
}

/** What would be lost. */
export async function lookInto(engine: Engine, { name, container, environment }: Removed): Promise<Found> {
  const { docker, cauldron } = engine;
  const inside = (containers: readonly ContainerSummary[]) => insideOf(engine, containers.filter(({ State }) => State === 'running').map(({ Id }) => Id));
  if (container) return { data: await dataOf(engine, [container]), changed: NOTHING, inside: await inside([container]) };
  const [label, volume] = [environment ? 'cauldron.project' : 'com.docker.compose.project', environment?.volume];
  const containers = await docker.containers.list({ all: true, filters: { label: [`${label}=${name}`] } });
  const look = async (): Promise<ProjectChanges | undefined> => {
    if (!environment || !volume) return NOTHING;
    const state = await cauldron.environments.changes(name);
    return state.unknown ? undefined : state;
  };
  const isOwn = ({ Name, Labels }: Volume) => Labels?.[label] === name && Name !== volume;
  const { named, unnamed } = await dataOf(engine, containers, isOwn);
  return { data: { named: named.filter((one) => one.volume !== volume), unnamed }, changed: await look().catch(() => undefined), inside: await inside(containers) };
}

const isAny = ({ paths, hasMore = false, otherChanged = false, commits = 0, stashes = 0 }: ProjectChanges): boolean =>
  paths.length > 0 || hasMore || otherChanged || commits > 0 || stashes > 0;

/** What the question says. The list of rows and the page Space both ask it. */
export interface RemovalWords {
  title: string;
  about: string;
  /** Gone for ever, whatever somebody answers. */
  lost: string | undefined;
  /** Programs and agents that run and end with it. */
  ends: string | undefined;
  /** For the tick. */
  data: string | undefined;
  /** Shown when the engine refused removal, could not check, or could not restart a program. */
  note: string | undefined;
}

/** Nobody looks into the container itself before the question, so this stands there each time. */
const INNER = 'Files changed inside the container are lost.';
/** Above what nothing can bring back. */
export const LOST = 'Permanently deleted:';
export const ENDS = 'Running:';

export function wordsForRemoval({ name, container }: Removed, { data, changed, inside, note }: Found): RemovalWords {
  const all = wordsForData(data);
  const { commits = 0, stashes = 0, paths = [], hasMore = false, otherChanged = false } = changed ?? NOTHING;
  const lost = [
    ...(changed ? [] : ['what was changed in the files here']),
    ...(paths.length > 0 || hasMore ? [`${wordsForChanged({ paths, hasMore })}, changed here`] : []),
    ...(otherChanged ? ['other changed files'] : []),
    ...(commits > 0 ? [plural(commits, 'unpushed commit')] : []),
    ...(stashes > 0 ? [plural(stashes, 'stash', 'stashes')] : []),
  ];
  const about = [
    ...(container ? [INNER] : []),
  ];
  return {
    title: `Remove “${name}”?`,
    about: about.join(' '),
    lost: lost.length > 0 ? listed(lost) : undefined,
    ends: wordsForInside(inside),
    data: all.length > 0 ? `Permanently delete ${listed(all)}.${alsoRemoved(data)}` : undefined,
    note,
  };
}

/** One question for several, because nobody reads the same one three times. */
export function wordsForSeveral(all: readonly [Removed, Found][]): RemovalWords {
  if (all.length === 1) return wordsForRemoval(...all[0]!);
  const containers = all.filter(([{ container }]) => container).length;
  const projects = all.length - containers;
  const words = all.map(([removed, found]) => [removed.name, wordsForRemoval(removed, found)] as const);
  const lost = words.flatMap(([name, { lost }]) => (lost ? `in ${name}, ${lost}` : []));
  const notes = words.flatMap(([name, { note }]) => (note ? `${name}: ${note}` : []));
  const [first] = all;
  const { data, ends } = wordsForRemoval(first![0], {
    data: { named: all.flatMap(([, { data }]) => data.named), unnamed: all.flatMap(([, { data }]) => data.unnamed) },
    changed: NOTHING,
    inside: all.flatMap(([, { inside }]) => inside),
  });
  return {
    title: `Remove ${listed([...(containers > 0 ? [plural(containers, 'container')] : []), ...(projects > 0 ? [plural(projects, 'project')] : [])])}?`,
    about: containers > 1 ? INNER.replace('container', 'containers') : containers > 0 ? INNER : '',
    lost: lost.length > 0 ? lost.join('; ') : undefined,
    ends,
    data,
    note: notes.length > 0 ? notes.join(' ') : undefined,
  };
}

/** What the person has seen, sent back to the engine on removal. Undefined when nobody could find out. */
export function seenOf({ changed, namesOnly }: Found): SeenChanges | undefined {
  if (!changed || changed.unknown) return undefined;
  const sum = namesOnly ? changed.namesSum : changed.allSum;
  if (!sum) return undefined;
  return namesOnly ? { sum, namesOnly: true } : { sum };
}

function sameShown(before: ProjectChanges | undefined, after: ProjectChanges): boolean {
  if (!before) return false;
  return (
    before.paths.length === after.paths.length &&
    before.paths.every((path, index) => path === after.paths[index]) &&
    (before.hasMore ?? false) === (after.hasMore ?? false) &&
    (before.otherChanged ?? false) === (after.otherChanged ?? false) &&
    (before.commits ?? 0) === (after.commits ?? 0) &&
    (before.stashes ?? 0) === (after.stashes ?? 0)
  );
}

/** Updates `found` after the engine refused removal so the next question reflects the new state. */
export function afterRefusal(found: Found, error: RemovalRefusedError, wasAsked: boolean): Found {
  const restartNote = error.restartErrors.length > 0 ? ` Could not start again: ${error.restartErrors.join('; ')}.` : '';
  if (error.reason === 'unknown') {
    const why = error.changes?.unknown;
    return {
      ...found,
      changed: undefined,
      namesOnly: false,
      note: `Cannot find out what changed in the files${why ? `: ${why}` : ''}.${restartNote}`,
    };
  }
  const fresh = error.changes;
  const before = new Set(found.changed?.paths ?? []);
  const added = fresh ? fresh.paths.filter((path) => !before.has(path)) : [];
  let lead: string;
  if (fresh && !fresh.unknown && sameShown(found.changed, fresh)) {
    lead = fresh.namesSum !== found.changed?.namesSum ? 'Other files changed before removal.' : 'Other files or their contents changed before removal.';
  } else {
    const detail = added.length > 0 && fresh && fresh.paths.length > 3 ? ` (including ${wordsForChanged({ paths: added, hasMore: false })})` : '';
    lead = `Files changed before removal${detail}.`;
  }
  return {
    ...found,
    changed: fresh && !fresh.unknown ? fresh : undefined,
    namesOnly: wasAsked,
    note: `${lead}${restartNote}`,
  };
}

/** Removes what `lookInto` has found, by its names, and nothing else. The files of a project are a copy, and go with it. */
export async function removeWhole(engine: Engine, { name, container, environment }: Removed, found: Found, withData: boolean): Promise<void> {
  const { cauldron } = engine;
  if (container) return removeContainer(engine, container, found.data, withData);
  const seen = environment?.volume ? seenOf(found) : undefined;
  await finished(await (environment ? cauldron.environments.rm(name, { files: true, ...(seen && { seen }) }) : cauldron.projects.down({ name })));
  await removeData(engine, found.data, withData);
}

/** Removes several selected items, keeping any whose files changed so the person is asked again. */
export async function removeSeveral(
  engine: Engine,
  all: readonly { id: string; removed: Removed; found: Found }[],
  withData: boolean,
  wasAsked: boolean,
  onError: (removed: Removed, error: unknown) => void,
): Promise<{ doneIds: string[]; refused: { id: string; removed: Removed; found: Found }[] }> {
  const doneIds: string[] = [];
  const refused: { id: string; removed: Removed; found: Found }[] = [];
  for (const item of all) {
    try {
      await removeWhole(engine, item.removed, item.found, withData);
      doneIds.push(item.id);
    } catch (error) {
      if (error instanceof RemovalRefusedError) {
        refused.push({ ...item, found: afterRefusal(item.found, error, wasAsked) });
      } else {
        doneIds.push(item.id);
        onError(item.removed, error);
      }
    }
  }
  return { doneIds, refused };
}

export { isAny };

async function finished(events: ReadableStream<ProjectEvent | EnvironmentEvent>): Promise<void> {
  let refused: { reason: 'changed' | 'unknown'; changes?: ProjectChanges; restartErrors?: string[]; text: string } | undefined;
  for await (const event of events) {
    if (event.type === 'step' && event.status === 'error' && (event.reason === 'changed' || event.reason === 'unknown')) {
      refused = { reason: event.reason, changes: event.changes, restartErrors: event.restartErrors, text: event.text };
    }
    if (event.type === 'end' && event.code !== 0) {
      if (refused) throw new RemovalRefusedError(refused.reason, refused.changes, event.error ?? refused.text, refused.restartErrors);
      throw new Error(event.error ?? `The code is ${event.code}`);
    }
  }
}
