import type { ContainerDetails } from '@cauldron/api-client';
import { useCallback, type ReactNode } from 'react';
import { useHost } from '../../host/host.ts';
import { useEngine, useMachine, useOperations, useOutside, useRecorder } from '../../model/engine.ts';
import { counted, memory, percent } from '../../model/format.ts';
import { statusOfProject, type Project } from '../../model/items.ts';
import { stateOfProject } from '../../model/making.ts';
import { isWebsite, shownPorts } from '../../model/ports.ts';
import { aboutOf } from '../../model/project-page.ts';
import { useCell } from '../../model/use-cell.ts';
import { Flames } from '../../ui/flames.tsx';
import { StatusMark } from '../../ui/status.tsx';
import { Tick } from './picked.tsx';
import { Ports } from './ports.tsx';
import { ProjectActions, StartProject, useProjectControl, useProjectMenu } from './project-actions.tsx';
import { Fold, Making, Row } from './row.tsx';
import styles from './rows.module.css';
import { useOffer, type Picks } from './use-picks.ts';

interface ProjectRowProps {
  project: Project;
  details: ReadonlyMap<string, ContainerDetails>;
  now: number;
  isOpen: boolean;
  isChosen: boolean;
  onFold(isOpen: boolean): void;
  picks: Picks | undefined;
  /** Its containers, if somebody has unfolded it. */
  children: ReactNode;
}

/** All containers of a project in one line, with what they need together. */
export function ProjectRow({ project, details, now, isOpen, isChosen, onFold, picks, children }: ProjectRowProps) {
  const host = useHost();
  const { cauldron } = useEngine();
  const { name, environment } = project;
  const operation = useCell(useOperations().shown).find((operation) => !environment && operation.project === name && !operation.end);
  const state = stateOfProject(project, details, now, operation?.command);
  const control = useProjectControl(project);
  const menu = useProjectMenu(project, control);
  useOffer(picks, name, control.run);
  // Nobody works in a project that only Compose knows, and this window has its own already. Both have a page.
  // What has no files has nothing to start, and says below it what helps.
  const isOff = (!control.runs || !!environment?.off) && 'text' in state && !('making' in state) && !state.tone;
  const open = async (apart: boolean) => {
    // Docker names the containers of a new project a moment before the list of projects has it.
    const known = environment ?? (await cauldron.environments.list().catch(() => [])).find((one) => one.name === name);
    const isElsewhere = !!known && !known.runsOnly && name !== host.place;
    host.do(isElsewhere ? { action: 'work', environment: name, ...(apart && { apart }) } : { action: 'open', view: 'project', params: { project: name } });
  };
  return (
    <Row
      id={name}
      isProject
      isOpen={isOpen}
      isChosen={isChosen}
      lead={
        <>
          {picks && <Tick id={name} name={name} picks={picks} />}
          <Fold isOpen={isOpen} label={isOpen ? `Hide the containers of ${name}` : `Show the containers of ${name}`} onFold={() => onFold(!isOpen)} />
          <StatusMark status={statusOfProject(project)} />
        </>
      }
      name={name}
      about={aboutOf(project)}
      onOpen={(apart) => void open(apart)}
      menu={menu}
      actions={<ProjectActions project={project} control={control} />}
      start={isOff && <StartProject project={project} control={control} />}
      below={
        <>
          {control.question}
          {children}
        </>
      }
    >
      {'making' in state ? <Making parts={state.making} text={state.text} time={counted(now - (environment?.operation ?? operation ?? { started: now }).started)} /> : <Sums project={project} state={state} />}
    </Row>
  );
}

/** What its containers need together. */
export function Sums({ project: { items }, state: { text, tone } }: { project: Project; state: { text: string; tone?: string } }) {
  const recorder = useRecorder();
  const outside = useOutside();
  const running = items.flatMap(({ container }) => (container?.State === 'running' ? container : []));
  const ids = running.map(({ Id }) => Id).join(' ');
  const cpu = useMachine((picture) => picture && sum(ids, (id) => picture.containers.get(id)?.cpu));
  const used = useMachine((picture) => picture && sum(ids, (id) => picture.containers.get(id)?.memory));
  const series = useCallback(() => ids.split(' ').map((id) => recorder.seriesOf(id)?.cpu), [recorder, ids]);
  // One can see the ports of its databases below it.
  const websites = running.filter((container) => shownPorts([container], outside).some(isWebsite));
  return (
    <>
      <span role="gridcell" data-cut>
        <Ports containers={websites} />
      </span>
      <span role="gridcell">{running.length > 0 && cpu !== undefined && <Flames recorder={recorder} series={series} width={59} />}</span>
      <span role="gridcell" className={styles.number}>
        {running.length > 0 && cpu !== undefined && percent(cpu)}
      </span>
      <span role="gridcell" className={styles.number}>
        {running.length > 0 && used !== undefined && memory(used)}
      </span>
      <span role="gridcell" className={styles.state} data-tone={tone} data-cut>
        {text}
      </span>
    </>
  );
}

const sum = (ids: string, valueOf: (id: string) => number | undefined) => ids.split(' ').reduce((sum, id) => sum + (valueOf(id) ?? 0), 0);
