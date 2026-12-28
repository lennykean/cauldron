import { useState } from 'react';
import { useHost } from '../../host/host.ts';
import { useEngine } from '../../model/engine.ts';
import { endingOf, type Project } from '../../model/items.ts';
import { filesWords, headlineOf } from '../../model/project-page.ts';
import type { Setup } from '../../model/setup.ts';
import { Button, IconButton } from '../../ui/button.tsx';
import { showMenu } from '../../ui/menu.tsx';
import { Spinner } from '../../ui/progress.tsx';
import { Keeps } from '../space/keeps.tsx';
import { useProjectMenu, type ProjectControl } from '../containers/project-actions.tsx';
import styles from './project.module.css';

interface HeaderProps {
  project: Project;
  setup: Setup | undefined;
  control: ProjectControl;
}

/** Its name, where it comes from, and the button for everything together. */
export function Header({ project, setup, control }: HeaderProps) {
  const files = project.environment && filesWords(project.environment, setup);
  return (
    <header className={styles.header}>
      <div>
        <h1>{project.name}</h1>
        {files ? (
          <p className={styles.working} role="status">
            <Spinner />
            {files.text}
          </p>
        ) : (
          <Headline project={project} setup={setup} />
        )}
      </div>
      <Actions project={project} control={control} />
      {files && <span className={styles.progress} style={{ '--part': files.part ?? 0 } as React.CSSProperties} aria-hidden />}
    </header>
  );
}

/** `acme/shop · main · 147 MB` */
function Headline({ project, setup }: Pick<HeaderProps, 'project' | 'setup'>) {
  const { origin, whole, more } = headlineOf(project, setup);
  return (
    <p className={styles.headline}>
      {origin && (
        <span data-tip={whole === origin ? undefined : whole} aria-label={whole || undefined}>
          {origin}
        </span>
      )}
      {more && <span>{more}</span>}
      <Keeps of={`project:${project.name}`} find={project.name} />
    </p>
  );
}

function Actions({ project, control }: { project: Project; control: ProjectControl }) {
  const host = useHost();
  const { cauldron } = useEngine();
  const { name, environment } = project;
  const { run, work, isBusy, runs } = control;
  const menu = useProjectMenu(project, control);
  const [isStopping, setStopping] = useState(false);
  const isEnding = !!endingOf(project);
  const operation = environment?.operation?.ended === null && !isEnding ? environment.operation : undefined;
  /** What to do then stands below, with the reason. */
  const hasNothing = environment?.volume === null;
  const interrupt = () => {
    setStopping(true);
    // If it has ended in the meantime, there is nothing to stop.
    void cauldron.environments
      .interrupt(operation!.id)
      .catch(() => {})
      .finally(() => setStopping(false));
  };
  return (
    <div className={styles.actions}>
      {work && (
        <Button look="outlined" icon="edit" disabled={isBusy} tip="Adds an editor and a terminal, without a restart" onClick={work}>
          Open in Editor
        </Button>
      )}
      {environment && !work && host.place !== name && (
        <Button look="solid" onClick={() => host.do({ action: 'work', environment: name })}>
          Open
        </Button>
      )}
      {operation ? (
        <Button look="outlined" icon="stop" disabled={isStopping} onClick={interrupt}>
          Stop
        </Button>
      ) : isEnding || (runs && !environment?.off) ? (
        <Button look="outlined" icon="stop" disabled={isBusy} onClick={() => run('stop')}>
          Stop
        </Button>
      ) : runs ? (
        <>
          <Button look="outlined" icon="stop" disabled={isBusy} onClick={() => run('stop')}>
            Stop All
          </Button>
          <Button look="solid" icon="start" disabled={isBusy} onClick={() => run('start')}>
            Start
          </Button>
        </>
      ) : (
        !hasNothing && (
          <Button look={host.place !== name && !work ? 'outlined' : 'solid'} icon="start" disabled={isBusy} onClick={() => run('start')}>
            Start
          </Button>
        )
      )}
      <IconButton icon="more" label="More" onClick={({ currentTarget }) => showMenu(menu(true), currentTarget)} />
    </div>
  );
}
