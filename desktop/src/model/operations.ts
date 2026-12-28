// What happens to Compose projects right now, whoever has asked for it: this view, another one, or
// the command line. wci tells it in events, and this turns them into a few words and numbers.

import { isUnsupported, type BuildError, type BuildEvent, type CauldronClient, type ProgressEvent, type ProjectEvent, type ProjectOperation, type ProjectSummary } from '@cauldron/api-client';
import { messageOf } from '@cauldron/shared';
import { Cell } from './cell.ts';
import { plural } from './format.ts';
import type { Project } from './items.ts';
import { measure, nextLayer, type PullLayer, type PullPicture } from './pull.ts';

/** A container, a network or a volume that something happens to. */
export type Step = Pick<ProgressEvent, 'id' | 'kind' | 'name' | 'service' | 'status' | 'text'>;

export interface ImagePull {
  id: string;
  name: string;
  /** Who needs it. */
  service: string | undefined;
  status: ProgressEvent['status'];
  text: string;
  /** The lowest first. */
  layers: PullLayer[];
}

/** An image that is being built. */
export interface Build {
  service: string;
  /** What its Dockerfile says about the step that is at work: `RUN npm ci`. */
  step: string;
  started: number;
  /** The last line that it has printed. */
  output: string | undefined;
}

export interface Operation {
  id: string;
  /** The command of Docker Compose: `up`, `down`, ... */
  command: string;
  project: string;
  started: number;
  /** This view has asked for it, and not another one or the command line. */
  isOwn: boolean;
  /** In the order in which it came to them. */
  steps: Step[];
  images: ImagePull[];
  /** Those that are at work. */
  builds: Build[];
  /** Why there is no image. The event that ends the operation says it in many more lines. */
  brokenBuild: string | undefined;
  /** All images together, from 0 to 1. It never goes back. */
  pulled: number;
  /** What Docker Compose would ask in a terminal. The number is for the answer. */
  question: { number: number; text: string } | undefined;
  /** `up` without `-d` goes on with the output of the containers. */
  attached: boolean;
  /** `watch` begins like `up`, and then waits for changes of the files. */
  watches: boolean;
  /** Somebody has pressed Stop, or Ctrl+C. */
  stopping: boolean;
  end: { code: number; error: string | undefined } | undefined;
}

export const begin = (id: string, command: string, project: string, started: number): Operation => ({
  id,
  command,
  project,
  started,
  isOwn: false,
  steps: [],
  images: [],
  builds: [],
  brokenBuild: undefined,
  pulled: 0,
  question: undefined,
  attached: false,
  watches: false,
  stopping: false,
  end: undefined,
});

/** What `watch` says when everything runs, and it begins to look for changes. */
const WATCH = { name: '#watch', begins: 'Watch enabled' };

/** The operation after this event. The one before stays as it was. */
export function after<T extends Operation>(operation: T, event: ProjectEvent): T {
  switch (event.type) {
    case 'operation':
      return { ...operation, id: event.id, command: event.command, project: event.project };
    case 'progress':
      return { ...progressed(operation, event), question: undefined };
    case 'build':
      return built(operation, event);
    case 'question':
      return { ...operation, question: { number: event.question, text: event.text } };
    case 'answer':
      return { ...operation, question: undefined };
    case 'attach':
      return { ...operation, attached: true };
    case 'log':
      return event.name === WATCH.name && event.text === WATCH.begins ? { ...operation, watches: true } : operation;
    // From here on, `run` belongs to the terminal.
    case 'ready':
      return { ...operation, end: { code: 0, error: undefined } };
    case 'end':
      return { ...operation, question: undefined, end: { code: event.code, error: event.error } };
    default:
      return operation;
  }
}

function built<T extends Operation>(operation: T, { service, now, error }: BuildEvent): T {
  const others = operation.builds.filter((build) => build.service !== service);
  if (error) return { ...operation, builds: others, brokenBuild: `${service}: ${whyBroken(error, operation.builds.find((build) => build.service === service)?.step)}` };
  if (!now) return { ...operation, builds: others };
  // `[web 2/4] RUN npm ci`: the name of the service stands in front of it already.
  return { ...operation, builds: [...others, { service, step: now.name.replace(/^\[[^\]]*\] /, ''), started: now.started, output: now.output }] };
}

/** `RUN npm ci ended with code 1. This step could not reach nodejs.org. Turn on cauldron-bridge to allow it.` */
function whyBroken({ message, file, first_line: line, exit_code: code }: BuildError, step: string | undefined): string {
  // The first line has the whole command once more. Those after it say what helps.
  const [first, ...rest] = message.split('\n').filter((text) => text.trim());
  const place = file && line ? ` (${file}, line ${line})` : '';
  return [`${step && code ? `${step} ended with code ${code}` : first}${place}${rest.length > 0 ? '.' : ''}`, ...rest].join(' ');
}

function progressed<T extends Operation>(operation: T, { kind, id, name, service, status, text, parent, current, total }: ProgressEvent): T {
  if (kind === 'layer') {
    const images = operation.images.map((image) => {
      if (image.id !== parent) return image;
      const before = image.layers.find((layer) => layer.id === id);
      const layer = nextLayer(before, { id, status: text, progressDetail: { current, total } });
      if (!layer || layer === before) return image;
      return { ...image, layers: before ? image.layers.map((each) => (each === before ? layer : each)) : [...image.layers, layer] };
    });
    return { ...operation, images, pulled: Math.max(operation.pulled, picture(images).progress) };
  }
  if (kind === 'image' && status !== 'working' && operation.builds.length > 0) operation = { ...operation, builds: operation.builds.filter((build) => build.service !== service) };
  if (kind === 'image' && (text === 'Pulling' || operation.images.some((image) => image.id === id))) {
    return { ...operation, images: put(operation.images, { layers: [], ...operation.images.find((image) => image.id === id), id, name, service, status, text }) };
  }
  return { ...operation, steps: put(operation.steps, { id, kind, name, service, status, text }) };
}

function put<T extends { id: string }>(list: T[], item: T): T[] {
  return list.some(({ id }) => id === item.id) ? list.map((each) => (each.id === item.id ? item : each)) : [...list, item];
}

/** All downloads together. Images share layers, and those only count once. */
export function picture(images: ImagePull[]): Omit<PullPicture, 'layers'> {
  return measure(new Map(images.flatMap(({ layers }) => layers).map((layer) => [layer.id, layer])).values());
}

/** Ctrl+C is not a failure. */
const INTERRUPTED = 130;

export const hasFailed = ({ end, stopping }: Operation): boolean => !!end && end.code !== 0 && end.code !== INTERRUPTED && !stopping;

/** The engine has found out beforehand that a container could not be replaced, and has left all of them alone. */
export const changedNothing = (operation: Operation): boolean => hasFailed(operation) && operation.steps.length > 0 && operation.steps.every(({ status }) => status === 'error');

const RUNS = new Set(['Started', 'Running', 'Healthy', 'Exited']);

/** From here on, `up` only shows what the containers print, and `watch` waits for changes. Nobody has to wait for that. */
export const onlyWatches = ({ attached, watches, steps }: Operation): boolean => {
  const containers = steps.filter(({ kind }) => kind === 'container');
  return watches || (attached && containers.length > 0 && containers.every(({ text, status }) => status !== 'working' && RUNS.has(text)));
};

/** It only waits for something, for as long as somebody wants. */
const PATIENT = new Set(['wait']);

/** What it does, and what it did not do if it fails. */
const VERBS: Record<string, [now: string, not: string]> = {
  up: ['Starting', 'start'],
  watch: ['Starting', 'start'],
  start: ['Starting', 'start'],
  create: ['Creating', 'create'],
  restart: ['Restarting', 'restart'],
  stop: ['Stopping', 'stop'],
  kill: ['Stopping', 'stop'],
  down: ['Removing', 'remove'],
  rm: ['Removing containers of', 'remove containers of'],
  pause: ['Pausing', 'pause'],
  unpause: ['Unpausing', 'unpause'],
  scale: ['Scaling', 'scale'],
  pull: ['Pulling images of', 'pull images of'],
  build: ['Building', 'build'],
  run: ['Preparing a command in', 'run a command in'],
  cp: ['Copying files of', 'copy files of'],
};

export function titleOf(operation: Operation): string {
  const [now, not] = VERBS[operation.command] ?? ['Working on', 'finish the work on'];
  return hasFailed(operation) ? `Could not ${not} ${operation.project}` : `${now} ${operation.project}`;
}

/**
 * Whether the row of a project says enough. That of an environment has everything. Compose alone only tells the strip
 * about images and mistakes.
 */
export function rowSays({ name, environment }: Project, operation: Operation): boolean {
  if ((environment?.project ?? name) !== operation.project) return false;
  return !!environment || (!hasFailed(operation) && !operation.question && operation.builds.length === 0 && operation.images.every(({ status }) => status !== 'working'));
}

export interface Activity {
  /** Empty right after the beginning. */
  text: string;
  /** Since when, if it is something that can take minutes. */
  since?: number;
  /** The last line that a program has printed. */
  output?: string;
}

/** What it is busy with at this moment, in one line. */
export function activityOf(operation: Operation): Activity {
  const { images, builds, question, stopping } = operation;
  if (stopping) return { text: 'Stopping' };
  if (question) return { text: `Waiting for an answer: ${question.text}` };
  const pulling = images.filter(({ status }) => status === 'working');
  if (pulling.length > 0) return { text: `Pulling ${pulling.length === 1 ? pulling[0]!.name : `${pulling.length} images`}` };
  // Of several, the one that people wait for the longest.
  const [build, ...others] = builds.toSorted((a, b) => a.started - b.started);
  if (!build) return { text: stepWords(operation) };
  return { text: `${build.service}: ${build.step}`, since: build.started, output: others.length > 0 ? `and ${plural(others.length, 'more image')}` : build.output };
}

function stepWords({ steps }: Operation): string {
  const working = steps.filter(({ status }) => status === 'working');
  // Waiting takes the longest. Whatever else happens in between says more.
  const [first] = working.filter(({ text }) => text !== 'Waiting');
  const text = first?.text ?? working[0]?.text;
  if (!text) return '';
  const same = working.filter((step) => step.text === text && step.kind === (first ?? working[0])!.kind);
  return `${text}${text === 'Waiting' ? ' for' : ''} ${namesOf(same)}`;
}

function namesOf(steps: Step[]): string {
  const [first, second, ...rest] = steps.map(({ kind, service, name }) => (kind === 'container' ? service ?? name : `${kind} ${name}`));
  if (rest.length > 0) return plural(steps.length, steps[0]!.kind);
  return second ? `${first} and ${second}` : first!;
}

/** The engine puts this in front of what it says itself, as Docker's command does. */
export const reasonOf = ({ end, brokenBuild }: Operation): string => (brokenBuild ?? end?.error ?? `The command ended with code ${end?.code}`).replace(/^Error response from daemon: /, '');

/** More often is not calm, and costs time. */
const PACE = 60;
const RETRY_AFTER = 1000;
/** A failure that is older does not explain anything any more. */
const FRESH = 10 * 60_000;

type Events = () => Promise<ReadableStream<ProjectEvent>>;

/** Follows all projects. */
export class Operations {
  /** Undefined until the engine has answered. */
  readonly projects = new Cell<readonly ProjectSummary[] | undefined>(undefined);
  /** False for a real Docker. Undefined until the engine has answered. */
  readonly supported = new Cell<boolean | undefined>(undefined);
  /** At most one for each project: what goes on, or what has failed. */
  readonly shown = new Cell<readonly Operation[]>([]);
  readonly #cauldron: CauldronClient;
  readonly #signal: AbortSignal;
  /** By project. */
  readonly #latest = new Map<string, Operation>();
  /** The IDs of all operations that somebody reads or has read. */
  readonly #known = new Set<string>();
  /** Projects that this view has just asked for something. Their operations do not have an ID yet. */
  readonly #beginning = new Set<string>();
  /** What this view has asked for last, by project. */
  readonly #requests = new Map<string, { command: string; events: Events }>();
  #timer: ReturnType<typeof setTimeout> | undefined;

  constructor(cauldron: CauldronClient, signal: AbortSignal) {
    this.#cauldron = cauldron;
    this.#signal = signal;
    void this.#followAll();
  }

  /** Begins something, and shows it from the first moment on. Resolves when it has ended. */
  async start(project: string, command: string, events: Events): Promise<Operation> {
    this.#requests.set(project, { command, events });
    this.#beginning.add(project);
    const operation = this.#put({ ...begin('', command, project, Date.now()), isOwn: true });
    try {
      return await this.#read(operation, await events());
    } catch (error) {
      return this.#put({ ...operation, end: { code: 1, error: messageOf(error) } });
    } finally {
      this.#beginning.delete(project);
    }
  }

  /** Undefined if nobody knows how. A project without containers is not in the list, so its files can be missing there. */
  again({ project, command }: Operation, files = this.projects.get()?.find(({ name }) => name === project)?.files): (() => void) | undefined {
    const known = this.#requests.get(project);
    if (known?.command === command) return () => void this.start(project, command, known.events);
    if (command === 'up' && files) return () => void this.start(project, command, () => this.#cauldron.projects.up(files, { detach: true }));
    return undefined;
  }

  /** What Ctrl+C does. */
  async interrupt(operation: Operation): Promise<void> {
    this.#put({ ...operation, stopping: true });
    // If it has ended in the meantime, there is nothing to stop.
    await this.#cauldron.projects.interrupt(operation.id, { signal: this.#signal }).catch(() => {});
  }

  /** Takes a failure away. */
  forget({ project, id }: Operation): void {
    if (this.#latest.get(project)?.id === id) this.#latest.delete(project);
    this.#tell();
  }

  async #followAll(): Promise<void> {
    while (!this.#signal.aborted) {
      try {
        const lists = await this.#cauldron.projects.followList({ signal: this.#signal });
        void this.#findFailures();
        for await (const list of lists) {
          this.supported.set(true);
          this.projects.set(list);
          for (const operation of list.flatMap(({ operations }) => operations)) void this.#follow(operation);
        }
      } catch (error) {
        // A real Docker will not learn this later.
        if (isUnsupported(error)) return this.supported.set(false);
      }
      if (!this.#signal.aborted) await new Promise((resolve) => setTimeout(resolve, RETRY_AFTER));
    }
  }

  /** What went wrong while no view was open. Only the last operation of a project counts. */
  async #findFailures(): Promise<void> {
    const all = await this.#cauldron.projects.operations({ signal: this.#signal }).catch(() => []);
    const last = new Map(all.map((operation) => [operation.project, operation]));
    for (const { id, command, project, started, ended, code, error } of last.values()) {
      if (ended === null || Date.now() - ended > FRESH || this.#latest.has(project)) continue;
      const operation = { ...begin(id, command, project, started), end: { code: code ?? 0, error: error ?? undefined } };
      if (hasFailed(operation)) this.#put(operation);
    }
  }

  async #follow({ id, command, project, started, ended }: ProjectOperation): Promise<void> {
    if (ended !== null || PATIENT.has(command) || this.#known.has(id) || this.#beginning.has(project)) return;
    this.#known.add(id);
    const operation = this.#put(begin(id, command, project, started));
    try {
      await this.#read(operation, await this.#cauldron.projects.follow(id, { tail: 0, signal: this.#signal }));
    } catch {
      // The engine is gone, and its operations with it.
      this.forget(operation);
    }
  }

  async #read(operation: Operation, events: ReadableStream<ProjectEvent>): Promise<Operation> {
    const isStopping = () => (this.#latest.get(operation.project) ?? operation).stopping;
    try {
      for await (const event of events) {
        if (event.type === 'operation') {
          this.#known.add(event.id);
          // It can have another name than the one that was asked for.
          this.#beginning.delete(operation.project);
          this.#latest.delete(operation.project);
          const request = this.#requests.get(operation.project);
          if (request) this.#requests.set(event.project, request);
        }
        operation = this.#put(after({ ...operation, stopping: isStopping() }, event));
        if (operation.end || onlyWatches(operation)) break;
      }
    } catch (error) {
      if (!operation.isOwn) throw error;
      operation = this.#put({ ...operation, stopping: isStopping(), end: { code: 1, error: messageOf(error) } });
    }
    if (!hasFailed(operation)) this.forget(operation);
    return operation;
  }

  #put(operation: Operation): Operation {
    this.#latest.set(operation.project, operation);
    this.#tell();
    return operation;
  }

  #tell(): void {
    this.#timer ??= setTimeout(() => {
      this.#timer = undefined;
      this.shown.set([...this.#latest.values()]);
    }, PACE);
  }
}
