import type { Environment } from '@cauldron/api-client';
import { useEffect, useState } from 'react';
import { useEngine } from '../../model/engine.ts';
import { listed } from '../../model/items.ts';
import { pathIn } from '../../model/project-page.ts';
import { Button } from '../../ui/button.tsx';
import type { ProjectControl } from '../containers/project-actions.tsx';
import styles from './project.module.css';

/** A change to the file does nothing until somebody wants that. So this says that there is one. */
export function Changed({ environment, control }: { environment: Environment; control: ProjectControl }) {
  const { configuration, applied } = environment;
  const modified = useModified(environment);
  /** Somebody has clicked. If the line went away now, the rows would move, and another button would be under the pointer. */
  const [isAsked, setAsked] = useState(false);
  const isNew = modified !== undefined && applied !== undefined && modified > applied;
  if (isAsked && configuration && (control.isBusy || !isNew)) {
    return (
      <section className={styles.copy}>
        <p role="status">{control.isBusy ? `Applying ${configuration}…` : `${configuration} applied`}</p>
        <span className={styles.gap} />
      </section>
    );
  }
  if (!configuration || !control.runs || control.isBusy || !isNew) return null;
  // Each of these says below its row why. The others run with what the file says.
  const kept = environment.containers.filter((row) => row.kept).map(({ name }) => name);
  return (
    <section className={styles.copy}>
      <p role="status">{kept.length > 0 ? `${configuration} changed, not applied to ${listed(kept)}` : `${configuration} changed`}</p>
      <Button look="solid" small onClick={() => (setAsked(true), control.run('rebuild'))}>
        Apply
      </Button>
    </section>
  );
}

/** When somebody has written into the file of the project last. */
function useModified({ volume, volumePath, configuration }: Environment): number | undefined {
  const { cauldron } = useEngine();
  const [modified, setModified] = useState<number>();
  useEffect(() => {
    if (!volume || !configuration) return;
    const stopped = new AbortController();
    const { signal } = stopped;
    const look = async () => {
      // Each line says that something in the volume has changed. The first one is there at once.
      for await (const _ of await cauldron.files.changes({ volume }, { signal })) {
        setModified((await cauldron.files.stat({ volume }, pathIn({ volumePath }, configuration), { signal })).modified);
      }
    };
    look().catch(() => {});
    return () => stopped.abort();
  }, [cauldron, volume, volumePath, configuration]);
  return modified;
}
