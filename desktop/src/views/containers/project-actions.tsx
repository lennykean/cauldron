// What one can do with a whole project: in the list of everything, and on its own page.

import type { ReactNode } from 'react';
import { useState } from 'react';
import { messageOf, nameOf } from '@cauldron/shared';
import { useHost } from '../../host/host.ts';
import { isActive, projectStop } from '../../model/ending.ts';
import { useEngine, useOperations } from '../../model/engine.ts';
import { endingOf, groupsOf, listed, type Project } from '../../model/items.ts';
import { pathIn } from '../../model/project-page.ts';
import { projectOf } from '../../model/projects.ts';
import { useCell } from '../../model/use-cell.ts';
import { IconButton } from '../../ui/button.tsx';
import type { MenuEntry } from '../../ui/menu.tsx';
import { useEnding } from './ending-question.tsx';
import { useRemoval } from './remove-question.tsx';

type Change = 'start' | 'stop' | 'restart' | 'rebuild';

export interface ProjectControl {
  /** `noCache` is for a rebuild. */
  run(what: Change, noCache?: boolean): void;
  /** Adds a container to work in, and goes there. What runs goes on. Undefined if there is one already. */
  work: (() => void) | undefined;
  isBusy: boolean;
  /** Something of it runs, or everything that should. */
  runs: boolean;
  isComplete: boolean;
  /** What a restart is about, in words. */
  restart: string;
  /** Asks first, because the containers do not come back. */
  remove: (() => void) | undefined;
  /** The question, if the editor does not ask it. */
  question: ReactNode;
}

/** Changes all containers of a project, in the order that they need. */
export function useProjectControl(project: Project): ProjectControl {
  const { name, environment, items } = project;
  const host = useHost();
  const { cauldron, docker } = useEngine();
  const operations = useOperations();
  const hasProjects = useCell(operations.supported);
  const [isChanging, setChanging] = useState(false);
  const ending = useEnding();
  const removal = useRemoval({ name, environment });

  // Whoever restarts the app does not want to lose the terminals next to it.
  const app = items.filter(({ plan }) => !plan?.isEnvironment);
  const restarted = app.length > 0 ? app : items;
  // Whoever works in a project can have started more than one with Compose.
  const composed = new Set(environment ? app.flatMap(({ container }) => (container && projectOf(container)) ?? []) : [name]);
  const isWorking = useCell(operations.shown).some((operation) => composed.has(operation.project) && !operation.end);
  const running = items.filter(({ container }) => container && isActive(container));

  const parts = groupsOf(restarted);

  const change = async (what: Change, noCache = false) => {
    const { environments, projects } = cauldron;
    if (environment && what === 'start') return drain(await environments.open(name));
    if (environment && what === 'stop') return drain(await environments.stop(name));
    if (what === 'rebuild') return environment && drain(await environments.rebuild(name, { noCache }));
    // Compose knows what has to be there first. A real Docker does not have it.
    const isComposed = hasProjects && app.length > 0;
    if (isComposed) for (const name of composed) operations.start(name, what, () => projects[what]({ name }));
    const alone = (what === 'restart' ? restarted : items).flatMap(({ container }) => (container && !(isComposed && composed.has(projectOf(container) ?? '')) ? container : []));
    await Promise.all(alone.map(({ Id }) => docker.containers[what](Id)));
  };
  const runNow = (what: Change, noCache?: boolean) => {
    setChanging(true);
    change(what, noCache)
      .catch((error) => host.do({ action: 'notify', kind: 'error', text: `Cannot ${what} ${name}: ${messageOf(error)}` }))
      .finally(() => setChanging(false));
  };
  /** Asks first if somebody would lose something. */
  const run = (what: Change, noCache?: boolean) => {
    if (what !== 'stop' && what !== 'restart') return runNow(what, noCache);
    if (what === 'stop') return ending.ask(projectStop(project), () => runNow(what));
    const ends = restarted.flatMap(({ container }) => container && isActive(container) ? container : []);
    ending.ask(
      {
        act: what,
        name: ends.length < running.length ? listed([...parts.own, ...parts.groups].map(({ name }) => name)) : name,
        containers: ends,
      },
      () => runNow(what),
    );
  };
  const work = async () => {
    try {
      const events = await cauldron.environments.open(name, { work: true });
      host.do({ action: 'work', environment: name });
      await drain(events);
    } catch (error) {
      host.do({ action: 'notify', kind: 'error', text: `Cannot open ${name}: ${messageOf(error)}` });
    }
  };
  return {
    run,
    work: environment?.runsOnly ? () => void work() : undefined,
    isBusy: isWorking || isChanging || removal.isBusy || ending.isBusy || !!endingOf(project),
    runs: running.length > 0,
    isComplete: running.length === items.filter(({ plan }) => plan?.state !== 'done').length,
    restart: `Restart ${restarted.length < items.length ? listed([...parts.own, ...parts.groups].map(({ name }) => name)) : name}`,
    remove: environment && !environment.runsOnly ? () => host.do({ action: 'remove', kind: 'environment', id: name }) : environment || hasProjects ? removal.ask : undefined,
    question: removal.question || ending.question,
  };
}

/** An operation goes on without anybody who reads it, but whoever has begun it wants to know when it ends. */
async function drain(events: ReadableStream<{ type: string }>): Promise<void> {
  for await (const _ of events);
}

interface ProjectButtonsProps {
  project: Project;
  control: ProjectControl;
}

export function ProjectActions({ project: { name, items }, control: { run, isBusy, runs, isComplete, restart } }: ProjectButtonsProps) {
  const host = useHost();
  const shell = items.find(({ plan, container }) => plan?.isEnvironment && container?.State === 'running')?.container;
  return (
    <>
      {shell && <IconButton icon="terminal" label={`Terminal in ${nameOf(shell)}`} onClick={() => host.do({ action: 'terminal', container: shell.Id })} />}
      <IconButton icon="logs" label={`Logs of ${name}`} onClick={() => host.do({ action: 'open', view: 'logs', params: { project: name } })} />
      {runs && !isComplete && <IconButton icon="start" label={`Start all of ${name}`} disabled={isBusy} onClick={() => run('start')} />}
      {runs && <IconButton icon="restart" label={restart} disabled={isBusy} onClick={() => run('restart')} />}
      {runs && <IconButton icon="stop" label={`Stop ${name}`} disabled={isBusy} data-stays="" onClick={() => run('stop')} />}
    </>
  );
}

export const StartProject = ({ project: { name }, control: { run, isBusy } }: ProjectButtonsProps) => (
  <IconButton icon="start" label={`Start ${name}`} disabled={isBusy} data-stays="" onClick={() => run('start')} />
);

/** Everything that is possible, for the menu of a row and of its page. */
export function useProjectMenu({ name, environment }: Project, { run, work, isBusy, runs, isComplete, restart, remove }: ProjectControl): (isOnItsPage?: boolean) => MenuEntry[] {
  const host = useHost();
  const busy = isBusy && 'Busy';
  const file = environment?.configuration;
  const edit = file && environment.volume ? [{ label: `Edit ${file}`, icon: 'file', run: () => host.do({ action: 'files', volume: environment.volume!, path: pathIn(environment, file) }) } satisfies MenuEntry] : [];
  return (isOnItsPage = false) => [
    ...(work
      ? [
          ...(isOnItsPage ? [] : [{ label: 'Open', icon: 'image', run: () => host.do({ action: 'open', view: 'project', params: { project: name } }) } satisfies MenuEntry]),
          { label: 'Open in Editor', icon: 'edit', disabled: busy, run: work } satisfies MenuEntry,
          ...edit,
          null,
        ]
      : []),
    ...(!work && isOnItsPage && edit.length > 0 ? [...edit, null] : []),
    ...(environment && !work && !isOnItsPage
      ? [
          { label: 'Open', icon: 'files', run: () => host.do({ action: 'work', environment: name }) } satisfies MenuEntry,
          { label: 'Open in New Tab', icon: 'browse', run: () => host.do({ action: 'work', environment: name, apart: true }) } satisfies MenuEntry,
          null,
        ]
      : []),
    { label: 'Logs', icon: 'logs', run: () => host.do({ action: 'open', view: 'logs', params: { project: name } }) },
    { label: 'Live Network', icon: 'map', disabled: !runs && 'Not running', run: () => host.do({ action: 'open', view: 'map', params: {} }) },
    ...(environment ? [{ label: 'Access…', icon: 'access', run: () => host.do({ action: 'open', view: 'access', params: { project: name } }) } satisfies MenuEntry] : []),
    { label: 'Space', icon: 'volume', run: () => host.do({ action: 'open', view: 'space', params: { find: name } }) },
    null,
    ...(isComplete ? [] : [{ label: 'Start', icon: 'start', disabled: busy, run: () => run('start') } satisfies MenuEntry]),
    ...(runs ? [{ label: 'Stop', icon: 'stop', disabled: busy, run: () => run('stop') } satisfies MenuEntry, { label: restart, icon: 'restart', disabled: busy, run: () => run('restart') } satisfies MenuEntry] : []),
    ...(environment ? [{ label: work ? `Apply ${file ?? 'Changes'}` : 'Rebuild', icon: 'reload', disabled: busy, run: () => run('rebuild') } satisfies MenuEntry] : []),
    ...(environment && !work ? [{ label: 'Rebuild Without Cache', icon: 'reload', disabled: busy, run: () => run('rebuild', true) } satisfies MenuEntry] : []),
    ...(environment ? [null, { label: 'Rename…', icon: 'edit', disabled: busy, run: () => host.do({ action: 'rename', environment: name }) } satisfies MenuEntry] : []),
    ...(remove ? [...(environment ? [] : [null]), { label: 'Remove…', icon: 'remove', run: remove } satisfies MenuEntry] : []),
  ];
}
