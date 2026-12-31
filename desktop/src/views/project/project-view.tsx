// One project: its containers, and while it is being made, what happens to each of them. The editor shows it when no
// file is open. The rows are the same as in the list of everything.

import type { CreateEnvironmentOptions } from '@cauldron/api-client';
import { attachList, messageOf } from '@cauldron/shared';
import { useEffect, useMemo, useState } from 'react';
import { useHost } from '../../host/host.ts';
import { Cell } from '../../model/cell.ts';
import { useEngine, useLists, useProjects, useSetup } from '../../model/engine.ts';
import { groupsOf, isUnderWay, type Item, type Project } from '../../model/items.ts';
import { newsOf } from '../../model/news.ts';
import { beganOf, hasLine, troubleOf } from '../../model/project-page.ts';
import type { Setup } from '../../model/setup.ts';
import { useCell } from '../../model/use-cell.ts';
import { useDetails } from '../../model/use-details.ts';
import { useNow } from '../../model/use-now.ts';
import { Button } from '../../ui/button.tsx';
import { Empty } from '../../ui/empty.tsx';
import { Spoken } from '../../ui/spoken.tsx';
import { ContainerRow } from '../containers/container-row.tsx';
import { GroupRow } from '../containers/group-row.tsx';
import { useProjectControl } from '../containers/project-actions.tsx';
import { Below } from '../containers/row-below.tsx';
import { RowOutput } from '../containers/row-output.tsx';
import rows from '../containers/rows.module.css';
import { Says, Trouble } from '../containers/trouble.tsx';
import { useHelp } from '../containers/use-help.ts';
import { NoEngine, WaitingForEngine } from '../no-engine.tsx';
import { readHomeDefaults } from '../settings/home-defaults.ts';
import { AboutCopy } from './about-copy.tsx';
import { Added } from './added.tsx';
import { Changed } from './changed.tsx';
import { Header } from './header.tsx';
import styles from './project.module.css';
import { useKnown } from './known.ts';
import { Extensions } from './extensions.tsx';
import { ImageProblem } from './image-problem.tsx';
import { LeftOut } from './left-out.tsx';
import { Record } from './record.tsx';

export function ProjectView({ project: name, state }: { project: string; state?: unknown }) {
  const host = useHost();
  const { status, error } = useLists();
  const found = useProjects();
  useEffect(() => host.title(name), [host, name]);
  if (status === 'failed') return <NoEngine error={error} />;
  if (!found) return <WaitingForEngine />;
  const project = found.projects.find((project) => project.name === name);
  if (project) return <Overview project={project} state={state} />;
  return (
    <Empty title={`No environment ${name}`} actions={<Button look="outlined" onClick={() => host.do({ action: 'work' })}>Show Containers</Button>}>
      <p>Removed or renamed</p>
    </Empty>
  );
}

const NO_SETUP = new Cell<Setup | undefined>(undefined);
const attachTree = (element: HTMLElement | null) => attachList(element, { vimKeys: true });

function Overview({ project, state }: { project: Project; state: unknown }) {
  const { environment, items } = project;
  const follower = useSetup(environment ?? { operation: null });
  const setup = useCell<Setup | undefined>(follower?.setup ?? NO_SETUP);
  const help = useHelp(project);
  const known = useKnown(state);
  const control = useProjectControl(project);
  const containers = useMemo(() => items.flatMap(({ container }) => container ?? []), [items]);
  const details = useDetails(containers);
  const now = useNow();
  /** The rows that show everything that has been written. */
  const [opened, setOpened] = useState<ReadonlySet<string>>(new Set());
  const toggle = (id: string) => setOpened((all) => (all.has(id) ? new Set([...all].filter((each) => each !== id)) : new Set(all).add(id)));

  const { own, groups } = groupsOf(items);
  const isBusy = isUnderWay(project);
  const began = environment && beganOf(environment, setup);
  const asking = items.find(({ plan }) => plan?.problem?.missing);
  const row = (item: Item) => (
    <ContainerRow
      key={item.id}
      item={item}
      details={details.get(item.container?.Id ?? '')}
      now={now}
      began={began}
      onToggle={() => toggle(item.id)}
      below={
        <>
          {/* Its last line is also the last one of its whole output. */}
          <Below item={item} project={project} help={help} hasLine={hasLine(item, project) && !opened.has(item.id)} asks={item === asking} onOutput={() => toggle(item.id)} />
          {opened.has(item.id) && <RowOutput item={item} setup={setup} output={follower?.output} onFile={help.openFile} />}
        </>
      }
    />
  );
  return (
    <div className={styles.view}>
      <Spoken value={project} newsOf={newsOf} />
      <Header project={project} setup={setup} control={control} />
      {control.question && <div className={rows.rows}>{control.question}</div>}
      <Notices project={project} setup={setup} />
      {environment?.runsOnly && environment.volume && <Changed environment={environment} control={control} />}
      {environment && <AboutCopy environment={environment} known={known} />}
      {environment && <Added environment={environment} known={known} />}
      {environment && <ImageProblem environment={environment} control={control} known={known} />}
      {environment && <LeftOut environment={environment} known={known} onFile={help.openFile} />}
      {environment && <Extensions environment={environment} known={known} />}
      {(!environment || environment.volume || environment.container) && (
        <div ref={attachTree} role="treegrid" aria-label={`Containers of ${project.name}`} className={rows.rows}>
          {own.map(row)}
          {groups.map((group) => (
            <GroupRow key={group.name} group={group} project={project} details={details} now={now}>
              {group.items.map(row)}
            </GroupRow>
          ))}
        </div>
      )}
      {environment && !isBusy && <Record environment={environment} setup={setup} output={follower?.output} onFile={help.openFile} />}
    </div>
  );
}

/** What is about the whole project, and not about one of its containers. */
function Notices({ project, setup }: { project: Project; setup: Setup | undefined }) {
  const host = useHost();
  const { cauldron } = useEngine();
  const help = useHelp(project);
  const { name, environment } = project;
  const [answered, setAnswered] = useState<number>();
  if (!environment) return null;
  const { source, operation } = environment;
  const question = setup?.question;
  const trouble = troubleOf(project, setup);

  /** Another branch is another project for wci, so it begins again. Nothing was there yet. */
  const beginAgain = async (from: CreateEnvironmentOptions['from']) => {
    try {
      const home = environment.runsOnly ? undefined : environment.home ?? await readHomeDefaults(cauldron);
      await cauldron.environments.rm(name).then((events) => events.cancel());
      await cauldron.environments.create({ name, from, home, runsOnly: environment.runsOnly }).then((events) => events.cancel());
    } catch (error) {
      host.do({ action: 'notify', kind: 'error', text: `Cannot create environment ${name}: ${messageOf(error)}` });
    }
  };
  const answer = (yes: boolean) => {
    setAnswered(question!.number);
    // Somebody else can have answered it already. Then there is nothing left to do.
    void cauldron.environments.answer(operation!.id, question!.number, yes).catch(() => {});
  };
  return (
    <>
      {question && question.number !== answered && (
        <Says text={question.text}>
          <Button look="outlined" small onClick={() => answer(true)}>
            Yes
          </Button>
          <Button look="outlined" small onClick={() => answer(false)}>
            No
          </Button>
        </Says>
      )}
      {trouble && <Trouble {...trouble} source={source} onAgain={({ login, from } = {}) => (from ? void beginAgain(from) : help.goOn(login))} />}
    </>
  );
}
