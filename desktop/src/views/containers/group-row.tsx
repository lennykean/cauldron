// Another Compose project that somebody has started in a terminal of this one, for example one of many samples. It is a
// part of the project, but can start and stop alone.

import type { ContainerDetails } from '@cauldron/api-client';
import type { ReactNode } from 'react';
import { useHost } from '../../host/host.ts';
import { useOperations } from '../../model/engine.ts';
import { statusOfProject, type Project } from '../../model/items.ts';
import { stateOfProject } from '../../model/making.ts';
import { fileOfGroup } from '../../model/project-page.ts';
import { useCell } from '../../model/use-cell.ts';
import { Button } from '../../ui/button.tsx';
import { StatusMark } from '../../ui/status.tsx';
import { ProjectActions, StartProject, useProjectControl, useProjectMenu } from './project-actions.tsx';
import { Sums } from './project-row.tsx';
import { Row } from './row.tsx';
import styles from './rows.module.css';
import { useHelp } from './use-help.ts';

interface GroupRowProps {
  group: Project;
  /** The project that it is a part of. */
  project: Project;
  details: ReadonlyMap<string, ContainerDetails>;
  now: number;
  level?: 1 | 2;
  /** Its containers. */
  children: ReactNode;
}

export function GroupRow({ group, project, details, now, level = 1, children }: GroupRowProps) {
  const host = useHost();
  const help = useHelp(project);
  const { name } = group;
  const operation = useCell(useOperations().shown).find((operation) => operation.project === name && !operation.end);
  const state = stateOfProject(group, details, now, operation?.command);
  const control = useProjectControl(group);
  const menu = useProjectMenu(group, control);
  const file = fileOfGroup(group, project);
  return (
    <div className={styles.group} role="rowgroup" aria-label={name}>
      <Row
        id={`group ${project.name}/${name}`}
        level={level}
        isOpen
        lead={<StatusMark status={statusOfProject(group)} />}
        name={name}
        about={
          file && (
            <Button link onClick={() => help.openFile({ path: file, line: 1 })}>
              {file}
            </Button>
          )
        }
        onOpen={() => host.do({ action: 'open', view: 'logs', params: { project: name } })}
        menu={menu}
        actions={<ProjectActions project={group} control={control} />}
        start={!control.runs && <StartProject project={group} control={control} />}
        below={control.question}
      >
        <Sums project={group} state={state} />
      </Row>
      <div className={styles.members}>{children}</div>
    </div>
  );
}
