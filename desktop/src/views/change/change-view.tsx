// Other variables and ports for a container that exists. It stays the same container, so nothing in it is lost.

import type { ContainerDetails, ContainerSummary, ImageDetails } from '@cauldron/api-client';
import { messageOf, nameOf } from '@cauldron/shared';
import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { useHost } from '../../host/host.ts';
import { useEngine, useLists } from '../../model/engine.ts';
import { wantsBack } from '../../model/changing.ts';
import { fromContainer, problemsIn, toChange, type RunOptions } from '../../model/run-options.ts';
import { portsInTheWay } from '../../model/run-plan.ts';
import { Button } from '../../ui/button.tsx';
import { Empty } from '../../ui/empty.tsx';
import { Waiting } from '../../ui/progress.tsx';
import { useWayBack } from '../containers/use-way-back.ts';
import { PortPart, VariablePart } from '../run/run-form.tsx';
import styles from '../run/run.module.css';

type Values = Pick<RunOptions, 'environment' | 'ports'>;

export function ChangeView({ container: id }: { container: string }) {
  const { containers, known } = useLists();
  const container = containers.find((each) => each.Id === id || nameOf(each) === id);
  const found = useFound(container?.Id);
  const host = useHost();
  const name = container && nameOf(container);
  useEffect(() => void (name && host.title(`Change ${name}`)), [host, name]);
  if (!container) return known.has('container') ? <Empty title={`No container ${id}`} /> : <Waiting label="Waiting for the engine" />;
  if (!found) return <Waiting label={`Loading ${name}`} />;
  return <ChangePage key={found.details.Id} container={container} {...found} />;
}

interface Found {
  details: ContainerDetails;
  image: ImageDetails | undefined;
}

/** What the container has now. What changes while somebody writes does not take their words away. */
function useFound(id: string | undefined): Found | undefined {
  const { docker } = useEngine();
  const [found, setFound] = useState<Found>();
  useEffect(() => {
    if (!id) return;
    const load = async () => {
      const details = await docker.containers.inspect(id);
      setFound({ details, image: await docker.images.inspect(details.Image).catch(() => undefined) });
    };
    // It can be gone by now, and then the list says so.
    load().catch(() => {});
  }, [docker, id]);
  return found;
}

function ChangePage({ container, details, image }: Found & { container: ContainerSummary }) {
  const host = useHost();
  const { cauldron } = useEngine();
  const { containers } = useLists();
  const name = nameOf(container);
  const options = useMemo(() => fromContainer(details, image), [details, image]);
  const [values, setValues] = useState<Values>(options);
  const [isDoing, setDoing] = useState(false);
  const [error, setError] = useState<string>();
  const runs = container.State === 'running';
  /** With what the form had before. The engine starts it then. */
  const hasFailed = wantsBack(container);
  const wayBack = useWayBack(container);
  const problems = useMemo(() => {
    const others = containers.filter(({ Id }) => Id !== details.Id);
    const taken = values.ports.flatMap((port, i) => portsInTheWay([port], others).map(({ owner, port: number }) => [`ports.${i}`, `${owner} uses port ${number}`]));
    return { ...Object.fromEntries(taken), ...problemsIn({ ...options, ...values }) } as Record<string, string>;
  }, [containers, details.Id, options, values]);
  // What did not run can run now, for example because a port is free.
  const hasChanged = hasFailed || JSON.stringify(toChange(values)) !== JSON.stringify(toChange(options));
  const apply = async (event: FormEvent) => {
    event.preventDefault();
    if (!hasChanged || isDoing || Object.keys(problems).length > 0) return;
    setDoing(true);
    setError(undefined);
    try {
      await cauldron.changeContainer(details.Id, toChange(values));
      host.do({ action: 'close' });
    } catch (error) {
      setError(messageOf(error));
      setDoing(false);
    }
  };
  return (
    <form className={styles.page} onSubmit={(event) => void apply(event)}>
      <header>
        <div className={styles.title}>
          <h1>Change {name}</h1>
          <p>Files are kept</p>
        </div>
        {hasFailed && (
          <Button look="outlined" disabled={isDoing || wayBack.isDoing} onClick={() => void wayBack.back().then(() => host.do({ action: 'close' }))}>
            Restore Old Values
          </Button>
        )}
        <Button look="solid" type="submit" disabled={!hasChanged || isDoing || Object.keys(problems).length > 0}>
          {isDoing ? 'Applying…' : hasFailed ? 'Apply and Start' : runs ? 'Apply and Restart' : 'Apply'}
        </Button>
      </header>
      {error && (
        <p className={styles.failed} role="alert">
          {error}
        </p>
      )}
      <div className={styles.form}>
        <VariablePart rows={values.environment} problems={problems} onChange={(environment) => setValues((now) => ({ ...now, environment }))} isHidden />
        <PortPart ports={values.ports} problems={problems} own={image?.Config} container={details.Id} onChange={(ports) => setValues((now) => ({ ...now, ports }))} />
      </div>
    </form>
  );
}
