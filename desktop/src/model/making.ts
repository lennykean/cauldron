// What a row says about a container while it is made: a bar with its parts, a few words, and a clock.

import type { ContainerDetails, ContainerSummary, EnvironmentContainer } from '@cauldron/api-client';
import { nameOf } from '@cauldron/shared';
import { amount } from './format.ts';
import { endingOf, isInTheMaking, isSpare, listed, statusOfItem, type Item, type Project } from './items.ts';
import { publishedPorts } from './ports.ts';
import { stateWords, type Status } from './status.ts';

/** A layer of a download, as wide as it is large, or a step of a build, which are all equally wide. */
export interface Part {
  size: number;
  /** Between 0 and 1. */
  done: number;
  /** A build does one step after the other, and `now` is the one that runs. All layers of a download come together. */
  kind?: 'now' | 'cached' | 'bad';
}

// A service or image name can precede the engine's explanation.
export function needsRegistryRoute(text?: string): boolean {
  return !!text && (text.includes('This site can’t download images by itself.') || text.includes('External registries require the Cauldron extension or local server.'));
}

const WHOLE: Part[] = [{ size: 1, done: 1 }];

export function partsOf({ state, dockerfile, parts = [], current = 0, total }: Pick<EnvironmentContainer, 'state' | 'dockerfile' | 'parts' | 'current' | 'total'>): Part[] {
  if (parts.length > 0) {
    // The steps of a build are equally wide, also while the first one downloads something, or the bar would jump after it.
    const isSized = !dockerfile && parts.every(({ state, total }) => total || state === 'done' || state === 'cached');
    return parts.map(({ state: part, current = 0, total }): Part => {
      const size = (isSized && total) || 1;
      if (part === 'done') return { size, done: 1 };
      if (part === 'cached') return { size, done: 1, kind: 'cached' };
      if (part === 'waiting') return { size, done: 0 };
      if (state === 'failed') return { size, done: 1, kind: 'bad' };
      // Nobody knows how far `npm ci` is.
      return { size, done: total ? current / total : dockerfile ? 1 : 0, ...(dockerfile && { kind: 'now' as const }) };
    });
  }
  if (state !== 'working') return [];
  return total ? [{ size: 1, done: current / total }] : WHOLE;
}

/** `downloading, 81 of 97 MB`, `step 4 of 5: npm ci`, `waits for db`. */
export function doingOf(plan: EnvironmentContainer): string {
  const { state, text, image, dockerfile, current = 0, total } = plan;
  if (state === 'failed') return failureOf(plan).words;
  if (state !== 'working') return text === 'not started' ? 'created' : text;
  if (!dockerfile && total && current >= total && text.startsWith('downloading')) return 'unpacking';
  // The name of its image stands next to this already.
  const words = image && text.endsWith(` ${image}`) ? text.slice(0, -image.length - 1) : text;
  return total && !dockerfile ? `${words}, ${amount(current, total)}` : words;
}

/** As many letters as fit into the end of a row. */
const SHORT = 34;

/**
 * What a row says about a failure, and what stands below it. wci has one text for both, which can be a few words or
 * several lines.
 */
export function failureOf({ text, container, dockerfile, parts = [], problem }: Pick<EnvironmentContainer, 'text' | 'container' | 'dockerfile' | 'parts' | 'problem'>, containers?: readonly ContainerSummary[]): { words: string; reason: string | undefined } {
  const taken = takenPort(problem?.text ?? text, containers);
  if (taken) return { words: `port ${taken.port} is taken`, reason: whyTaken(taken) };
  const damaged = damagedVolume(problem?.text ?? text);
  if (damaged) return { words: 'volume damaged', reason: `The volume ${damaged} is damaged. A repair keeps the damaged one under another name.` };
  if (hasDamagedFiles(problem?.text ?? text)) return { words: 'files damaged', reason: 'Files changed in the container are damaged. The image and the volumes are not.' };
  const missing = missingImage(problem?.text ?? text);
  if (missing) return { words: 'image not found', reason: missing.reason };
  const isLabel = !!problem && text !== problem.text && !/\.$|\n/.test(text);
  const isShort = text.length <= SHORT && !/\.$|\n/.test(text);
  const reason = problem?.text ?? text;
  // Run removes the container on a failed start, even if the image is here.
  let words = 'failed to start';
  if (isLabel || isShort) words = text;
  else if (!container && dockerfile) {
    const step = parts.findIndex(({ state }) => state === 'working');
    words = step < 0 ? 'build failed' : `step ${step + 1} of ${parts.length} failed`;
  } else if (!container && /^(There is no image |No such image: )/.test(reason)) words = 'no image';
  // With its last lines below it, nobody needs to know the code.
  const saysNothing = !!problem?.output.length && /(ended with code|exit code:?) \d+\.?$/i.test(reason);
  return { words, reason: reason === words || saysNothing ? undefined : reason };
}

export interface TakenPort {
  port: string;
  /** The name of the container that has it. */
  by: string | undefined;
  /** Nobody has it any more. */
  isFree?: boolean;
}

/**
 * Two projects often want the same port, such as 5432. The engine does not tell a project what is in another one, but
 * whoever reads this sees all `containers` anyway.
 */
export function takenPort(text: string, containers?: readonly ContainerSummary[]): TakenPort | undefined {
  const [, port, named] = /:(\d+) failed: port is already allocated(?: by container (\S+))?/.exec(text) ?? [];
  if (!port) return undefined;
  if (named || !containers) return { port, by: named };
  const holder = publishedPorts(containers).find((place) => String(place.port) === port)?.container;
  return holder ? { port, by: nameOf(holder) } : { port, by: undefined, isFree: true };
}

export const whyTaken = ({ port, by, isFree }: TakenPort): string => (by ? `Port ${port} is taken by ${by}.` : isFree ? `Port ${port} is free again.` : 'Another container has this port.');

/** The words of registries about an image that they do not have, or do not want to show. */
export function missingImage(text: string): { image: string; reason: string } | undefined {
  const [, unknown, hidden] = /manifest for (\S+) not found|pull access denied for ([^\s,]+)/.exec(text) ?? [];
  const image = unknown ?? hidden;
  if (!image) return undefined;
  const [, registry = 'Docker Hub', name = image] = /^((?:localhost|[^/]*[.:][^/]*)(?=\/))\/(.+)$/.exec(image) ?? [];
  const [, repository, tag] = /^(.+?):([^:/]+)$/.exec(name) ?? [];
  if (hidden) return { image, reason: `${registry} has no image ${name}, or it needs a login.` };
  return { image, reason: tag ? `${registry} has no image ${repository} with the tag “${tag}”.` : `${registry} has no image ${name}.` };
}

/** The name of a volume that has to be rescued before the container can start. */
export const damagedVolume = (text: string): string | undefined => /The volume (\S+) is damaged and cannot be opened/.exec(text)?.[1];

/** Whether the files of the container itself have to be repaired before it can start. */
export const hasDamagedFiles = (text: string): boolean => /The files of the container \S+ are damaged and cannot be opened/.test(text);

/** What Compose is asked for when somebody wants that a project runs. */
export const STARTS: ReadonlySet<string> = new Set(['up', 'start', 'restart', 'watch']);

/** A project in one row. While it is made, it has one part for each of its containers. */
export type ProjectState = { making: Part[]; text: string } | { text: string; tone?: 'bad' | 'ask' };

/** `command` is what Compose does with it, if nobody works in it. */
export function stateOfProject({ environment, items: all }: Project, details: ReadonlyMap<string, ContainerDetails>, now: number, command?: string): ProjectState {
  const items = all.filter((item) => !isSpare(item));
  const ending = endingOf({ environment }) ?? (command === 'stop' ? 'stopping' : command === 'down' ? 'removing' : undefined);
  if (ending) return { text: ending };
  const isBusy = (!!environment?.operation && environment.operation.ended === null) || (!!command && STARTS.has(command));
  if (environment?.filesGone) return { text: 'files are gone', tone: 'bad' };
  const failed = items.find((item) => statusOfItem(item) === 'failed');
  if (failed) return { text: `${failed.name} failed`, tone: 'bad' };
  const asks = items.find(({ plan }) => plan?.problem?.missing);
  if (asks) return { text: `needs ${asks.plan!.problem!.missing!.file}`, tone: 'ask' };
  const lacks = [...new Set(items.flatMap(({ plan, container }) => (container?.State !== 'running' && plan?.lacks) || []))];
  if (lacks.length > 0) return { text: `needs ${listed(lacks)}`, tone: 'ask' };
  if (environment?.operation?.error && !environment.volume && !environment.container) return { text: 'clone failed', tone: 'bad' };
  if (environment && !environment.volume && !environment.container && !items.some(({ plan }) => plan?.state === 'working')) {
    // The page was closed in the middle of it, and nothing of it is there.
    if (!isBusy) return { text: 'interrupted, no files', tone: 'bad' };
    return { making: [{ size: 1, done: 0 }], text: environment.source && 'folder' in environment.source ? 'copying files' : 'getting files' };
  }
  const running = items.filter(({ container }) => container?.State === 'running');
  if (isBusy || items.some(isInTheMaking)) return { making: items.map(partOf), text: items.length > 1 ? `starting, ${running.length} of ${items.length}` : 'starting' };
  // Somebody has removed its containers, and that is not the same as one that has never run.
  const [first] = items;
  if (first?.plan?.isEnvironment && !first.container && first.plan.text !== 'not started' && first.plan.state === 'stopped') return { text: first.plan.text };
  if (running.length === 0) return { text: lastState(environment?.used ?? undefined, items, details, now) };
  const waiting = items.filter(({ plan, container }) => plan?.state !== 'done' && container?.State !== 'running');
  if (environment?.off) return { text: `editor off, ${running.length} running` };
  if (waiting.length > 0) return { text: `${running.length} of ${items.length} running` };
  const starts = running.flatMap(({ container }) => details.get(container!.Id)?.State ?? []).toSorted((a, b) => Date.parse(a.StartedAt) - Date.parse(b.StartedAt));
  return { text: stateWords('running', starts[0], now) };
}

function partOf({ plan, container }: Item): Part {
  if (container?.State === 'running' || plan?.state === 'running' || plan?.state === 'done') return { size: 1, done: 1 };
  if (plan?.state !== 'working') return { size: 1, done: 0 };
  const parts = partsOf(plan);
  const size = parts.reduce((sum, part) => sum + part.size, 0);
  return { size: 1, done: parts.reduce((sum, part) => sum + part.size * (part.kind === 'now' ? 0 : part.done), 0) / (size || 1) };
}

/** The container that has stopped last says when. */
function lastState(used: number | undefined, items: Item[], details: ReadonlyMap<string, ContainerDetails>, now: number): string {
  const ended = items.flatMap(({ container }) => details.get(container?.Id ?? '') ?? []).filter(({ State }) => Date.parse(State.FinishedAt) > 0);
  const last = ended.toSorted((a, b) => Date.parse(a.State.FinishedAt) - Date.parse(b.State.FinishedAt)).at(-1);
  if (!last && !used) return stateWords('created', undefined, now);
  const status: Status = 'exited';
  return stateWords(status, last ? { ...last.State, ExitCode: 143, OOMKilled: false } : ({ FinishedAt: new Date(used!).toISOString(), ExitCode: 143, OOMKilled: false, Error: '' } as ContainerDetails['State']), now);
}
