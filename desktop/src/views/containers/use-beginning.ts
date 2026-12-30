// What Enter does in the field where everything new begins.

import type { CreateEnvironmentOptions, EnvironmentHome, EnvironmentTemplate } from '@cauldron/api-client';
import { messageOf, templateOffers, type Known, type Wish } from '@cauldron/shared';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useHost } from '../../host/host.ts';
import { attemptAfter, beginAttempt, canOpen, type Attempt } from '../../model/attempt.ts';
import { useEngine, useLists, useOutside, useProjects, useRuns } from '../../model/engine.ts';
import { archiveOf, sizeOf, unreadableIn } from '../../model/folder/archive.ts';
import type { Item } from '../../model/folder/folder.ts';
import { withUnreadable } from '../../model/folder/left.ts';
import { knownNames } from '../../model/known-images.ts';
import { useStart } from '../../model/use-start.ts';
import { isCommand, isReady } from '../../model/run-options.ts';
import { readHomeDefaults } from '../settings/home-defaults.ts';

interface CreateMore {
  /** The files of a folder. They end if somebody stops reading, so this goes on until everything is there. */
  items?: Item[];
  /** Files that somebody goes on without. */
  without?: string[];
  /** Gets the folder once more, and begins with that. False if somebody has changed their mind. */
  readAgain?(): Promise<boolean>;
  /** Start only these. */
  containers?: string[];
  /** Volumes that an earlier project has left, for this one. */
  take?: string[];
  /** Passwords that nobody has chosen. */
  madeUp?: Record<string, string>;
  /** In a new tab of the browser. */
  apart?: boolean;
}

/** Returns the name of the project, as soon as its files are there. */
export type Create = (options: CreateEnvironmentOptions, more?: CreateMore) => Promise<string | undefined>;

export interface Beginning {
  /** What is there already, for the suggestions. */
  known: Known;
  /** Whether the engine makes projects from folders. */
  takesFolders: boolean;
  /** Until the project has its files, or if they could not be had. */
  attempt: Attempt | undefined;
  create: Create;
  /** Tries it once more, for example with a login. */
  again(change?: Pick<CreateEnvironmentOptions, 'login'> & Partial<Pick<CreateEnvironmentOptions, 'from'>>): void;
  /** Goes on without the files that cannot be read. */
  leaveOut(): void;
  cancel(): void;
  /** While Cauldron asks what an image needs, until its container has a row. Or why it cannot run. */
  run: { image: string; name?: string; failure?: string } | undefined;
  /** Its row is there, or somebody does not want it any more. */
  endRun(): void;
  fulfill(wish: Exclude<Wish, { does: 'chooseFolder' | 'look' }>, more?: { name?: string; apart?: boolean; home?: EnvironmentHome }): void;
}

/** `onThere` is called when a new project has its files, and has to stay the same function. */
export function useBeginning({ templates, sources }: Ways, onThere: () => void): Beginning {
  const host = useHost();
  const { cauldron } = useEngine();
  const known = useKnown(templates);
  const canRun = !!useRuns()?.isSupported;
  const [attempt, setAttempt] = useState<Attempt>();
  /** Of the last attempt, for the next one. */
  const last = useRef<CreateMore>({});
  const knownProjects = useRef(known.projects);
  knownProjects.current = known.projects;
  const stopped = useRef(new AbortController());

  const isRunning = useRef(new AbortController());
  const [run, setRun] = useState<Beginning['run']>();
  const startImage = useStart();
  const endRun = useCallback(() => {
    isRunning.current.abort();
    setRun(undefined);
  }, []);
  const begin = async (image: string) => {
    isRunning.current.abort();
    const { signal } = (isRunning.current = new AbortController());
    setRun({ image });
    try {
      const name = await startImage(image, { signal });
      if (signal.aborted) return;
      setRun(name === undefined ? undefined : { image, name });
      onThere();
    } catch (error) {
      if (!signal.aborted) setRun({ image, failure: messageOf(error) });
    }
  };

  /** Whatever is left would only be in the way of the next attempt. But what it was given is not its own, so that stays. */
  const forget = useCallback(async ({ project, options: { from } }: Attempt, isNew: boolean, hasEarlier: boolean) => {
    if (!project || !isNew) return;
    try {
      // To the end, because whoever tries again wants the same name.
      for await (const event of await cauldron.environments.rm(project, 'folder' in from && !hasEarlier ? { volumes: true } : { files: true })) void event;
    } catch {
      // Then its row stays in the list, and somebody can remove it there.
    }
  }, [cauldron]);

  const create = useCallback<Create>(
    // The login is used once. Nobody can read it here afterwards.
    async ({ login, ...options }, more = {}) => {
      const { items, without = [], containers, take, madeUp, apart } = (last.current = more);
      stopped.current.abort();
      const { signal } = (stopped.current = new AbortController());
      let attempt = beginAttempt(options);
      let isOpen = false;
      /** With the name of one that is there, an attempt fails, and that one must stay. */
      const before = new Set(knownProjects.current);
      const isNew = () => !before.has(attempt.project ?? '');
      setAttempt(attempt);
      try {
        // Then there is no need to begin before somebody has decided.
        if (items?.some(({ isUnreadable }) => isUnreadable)) throw new Error('Some files cannot be read');
        // A new project has no ID yet. A matching display name must never confer access.
        if (!options.runsOnly && !options.home) {
          const home = await readHomeDefaults(cauldron, undefined, signal);
          signal.throwIfAborted();
          attempt = { ...attempt, options: { ...options, home } };
        }
        const { from } = options;
        const source = items && 'folder' in from ? { ...from, size: sizeOf(items), ...(without.length > 0 && { left: withUnreadable(without, from.left ?? []) }) } : from;
        for await (const event of await cauldron.environments.create({ ...attempt.options, from: source, login, archive: items && archiveOf(items), containers, take, madeUp, signal })) {
          attempt = attemptAfter(attempt, event);
          if (attempt.hasFiles) setAttempt(undefined);
          else if (!attempt.failure) setAttempt(attempt);
          if (!isOpen && !options.runsOnly && canOpen(attempt, !!items)) {
            isOpen = true;
            host.do({ action: 'work', environment: attempt.project!, ...(apart && { apart }) });
          }
          if (attempt.failure || (attempt.hasFiles && !items)) break;
        }
      } catch (error) {
        if (signal.aborted) return void forget(attempt, isNew(), !!take);
        attempt = { ...attempt, failure: { text: messageOf(error) } };
      }
      // Its own page says what has gone wrong, if it is open already.
      if (!attempt.failure || isOpen) {
        setAttempt(undefined);
        onThere();
        return attempt.failure ? undefined : attempt.project;
      }
      await forget(attempt, isNew(), !!take);
      const files = items && (await unreadableIn(items));
      if (!signal.aborted) setAttempt(files?.length ? { ...attempt, failure: { ...attempt.failure, files } } : attempt);
      return undefined;
    },
    [cauldron, host, forget, onThere],
  );

  return {
    known,
    run,
    endRun,
    takesFolders: sources.includes('folder'),
    attempt,
    create,
    again(change) {
      const { readAgain } = last.current;
      if (attempt?.failure?.files && readAgain) void readAgain().then((isBegun) => isBegun && setAttempt(undefined));
      else if (attempt) void create({ ...attempt.options, ...change }, last.current);
    },
    leaveOut() {
      const { items = [], without = [] } = last.current;
      const files = attempt?.failure?.files;
      if (files) void create(attempt.options, { ...last.current, items: items.filter(({ path }) => !files.includes(path)), without: [...without, ...files] });
    },
    cancel() {
      stopped.current.abort();
      setAttempt(undefined);
    },
    fulfill(wish, { name, apart, home } = {}) {
      switch (wish.does) {
        case 'open':
          return host.do({ action: 'work', environment: wish.project, ...(apart && { apart }) });
        case 'type':
          return host.do({ action: 'type', command: wish.command });
        case 'search':
          // A real Docker has no runs, and there one can only pull it.
          return host.do({ action: 'open', view: canRun ? 'run' : 'pull', params: { search: wish.image } });
        case 'run':
          // A real Docker has no runs, and a command can have a mistake in it. The form says which one.
          if (canRun && !wish.asks && (!isCommand(wish.image) || isReady(wish.image))) return void begin(wish.image);
          return host.do({ action: 'open', view: 'run', params: { image: wish.image, ...(!wish.asks && isReady(wish.image) && { start: true }) } });
        case 'create':
          return void create({ from: wish.from, home, ...((name ?? wish.name) && { name: name ?? wish.name }), ...(!wish.runs && { filesOnly: true }) }, { apart });
      }
    },
  };
}

function useKnown(templates: EnvironmentTemplate[]): Known {
  const { images } = useLists();
  const projects = useProjects()?.projects;
  const canPull = useOutside()?.canPull;
  return useMemo(
    () => ({
      projects: projects?.flatMap(({ name, environment }) => (environment ? name : [])) ?? [],
      templates: templateOffers(templates, canPull),
      images: [...images.flatMap(({ RepoTags }) => RepoTags ?? []).filter((name) => name !== '<none>:<none>' && !name.startsWith('cauldron/tools:')), ...knownNames],
    }),
    [projects, templates, images, canPull],
  );
}

/** How a project can begin, besides an address and an image. */
export interface Ways {
  templates: EnvironmentTemplate[];
  sources: string[];
}

/** Undefined until the engine has answered. One without these still has everything else. */
export function useWays(): Ways | undefined {
  const { cauldron } = useEngine();
  const [ways, setWays] = useState<Ways>();
  useEffect(() => {
    const { environments } = cauldron;
    void Promise.all([environments.templates().catch(() => []), environments.sources().catch(() => [])]).then(([templates, sources]) => setWays({ templates, sources }));
  }, [cauldron]);
  return ways;
}
