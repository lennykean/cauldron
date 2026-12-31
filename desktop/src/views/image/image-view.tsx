import { useEffect, useMemo, useState } from 'react';
import type { ImageDetails, ImageStep } from '@cauldron/api-client';
import { isBuiltInTerminal, messageOf } from '@cauldron/shared';
import { useHost } from '../../host/host.ts';
import { useEngine, useLists } from '../../model/engine.ts';
import { ago, bytes, plural, shortId } from '../../model/format.ts';
import { layersOf, type Step, type StepLayer } from '../../model/image-steps.ts';
import { quote } from '../../model/run-options.ts';
import { Button, IconButton } from '../../ui/button.tsx';
import { Empty } from '../../ui/empty.tsx';
import { showMenu, type MenuEntry } from '../../ui/menu.tsx';
import { Page, PageSection } from '../../ui/page.tsx';
import { Waiting } from '../../ui/progress.tsx';
import { Rows } from '../../ui/rows.tsx';
import { Strata, type Stratum } from '../../ui/strata.tsx';
import { ContainerLinks } from '../container-links.tsx';
import styles from './image.module.css';

export function ImageView({ image: wanted }: { image: string }) {
  const host = useHost();
  const { containers } = useLists();
  const { details, history, error } = useImage(wanted);
  const name = details?.RepoTags?.includes(wanted) ? wanted : (details?.RepoTags?.[0] ?? (details ? shortId(details.Id) : wanted));
  useEffect(() => host.title(name), [host, name]);
  if (error) {
    return (
      <Empty
        title={`No image ${wanted}`}
        actions={
          <Button look="solid" icon="pull" onClick={() => host.do({ action: 'open', view: 'pull', params: { image: wanted } })}>
            Pull
          </Button>
        }
      >
        {/* That it is not there says the title. */}
        {!/no such image/i.test(error) && <p>{error}</p>}
      </Empty>
    );
  }
  if (!details || !history) return <Waiting />;
  const builtIn = isBuiltInTerminal(name, details.Config.Labels);
  const menu: MenuEntry[] = [
    { label: 'Copy Name', icon: 'copy', run: () => host.do({ action: 'copy', text: name }) },
    { label: 'Copy ID', icon: 'copy', detail: shortId(details.Id), run: () => host.do({ action: 'copy', text: details.Id }) },
  ];
  if (!builtIn) {
    menu.unshift({ label: 'Pull Again', icon: 'pull', disabled: !details.RepoTags?.length && 'No name', run: () => host.do({ action: 'open', view: 'pull', params: { image: name } }) });
    menu.push(null, { label: 'Remove…', icon: 'remove', run: () => host.do({ action: 'remove', kind: 'image', id: name }) });
  }
  const users = containers.filter(({ ImageID }) => ImageID === details.Id);
  const others = (details.RepoTags ?? []).filter((tag) => tag !== name);
  return (
    <Page
      title={name}
      actions={
        <>
          <Button look="outlined" onClick={() => host.do({ action: 'open', view: 'run', params: { image: name } })}>
            Options…
          </Button>
          <Button look="solid" icon="start" onClick={() => host.do({ action: 'open', view: 'run', params: { image: name, start: true } })}>
            Run
          </Button>
          <IconButton icon="more" label="More" onClick={(event) => showMenu(menu, event.currentTarget)} />
        </>
      }
      meta={
        <>
          {builtIn && <span>Built in</span>}
          <span>{bytes(details.Size)}</span>
          {details.Created && <span>Created {ago(Date.now() - Date.parse(details.Created))}</span>}
          <span>
            {details.Os}/{details.Architecture}
          </span>
          {others.length > 0 && <span>Also {others.join(', ')}</span>}
        </>
      }
      aside={
        <>
          <PageSection title="Containers">
            <ContainerLinks containers={users} none="None" />
          </PageSection>
          <Configuration details={details} />
        </>
      }
    >
      <Layers details={details} history={history} />
    </Page>
  );
}

function Layers({ details, history }: { details: ImageDetails; history: ImageStep[] }) {
  const layers = useMemo(() => layersOf(history), [history]);
  const [open, setOpen] = useState<number>();
  const strata = useMemo(
    () =>
      layers.map(
        (layer, i): Stratum => ({
          id: details.RootFS?.Layers?.[i] ?? `${details.Id} ${i}`,
          size: layer.size,
          state: 'stone',
          content: <LayerSteps layer={layer} open={open === i} onToggle={() => setOpen(open === i ? undefined : i)} />,
        }),
      ),
    [layers, details, open],
  );
  return (
    <PageSection title={plural(layers.length, 'layer')}>
      <Strata layers={strata} label="Layers" />
    </PageSection>
  );
}

function LayerSteps({ layer: { step, size, settings }, open, onToggle }: { layer: StepLayer; open: boolean; onToggle(): void }) {
  return (
    <div className={styles.layer} data-open={open || undefined}>
      {settings.toReversed().map((setting, i) => (
        <StepText key={i} step={setting} />
      ))}
      <button type="button" className={styles.main} aria-expanded={open} onClick={onToggle}>
        <StepText step={step} />
        <span className={styles.size}>{bytes(size)}</span>
      </button>
    </div>
  );
}

function StepText({ step: { instruction, text } }: { step: Step }) {
  return (
    <code className={styles.step}>
      <b>{instruction}</b> {text}
    </code>
  );
}

function Configuration({ details: { Config, Id } }: { details: ImageDetails }) {
  const { Entrypoint, Cmd, WorkingDir, User, Env, ExposedPorts, Volumes, Labels } = Config;
  const list = (texts: string[] = []) =>
    texts.length > 0 && (
      <ul>
        {texts.map((text) => (
          <li key={text}>
            <code>{text}</code>
          </li>
        ))}
      </ul>
    );
  const words = (list: string[] | undefined) => !!list?.length && <code>{list.map(quote).join(' ')}</code>;
  return (
    <PageSection title="Configuration">
      <Rows
        rows={[
          ['Entrypoint', words(Entrypoint)],
          ['Command', words(Cmd)],
          ['Working directory', WorkingDir && <code>{WorkingDir}</code>],
          ['User', User && <code>{User}</code>],
          ['Ports', list(Object.keys(ExposedPorts ?? {}))],
          ['Volumes', list(Object.keys(Volumes ?? {}))],
          ['Environment', list(Env)],
          ['Labels', list(Object.entries(Labels ?? {}).map(([name, value]) => `${name}=${value}`))],
          ['ID', <code key="id">{shortId(Id)}</code>],
        ]}
      />
    </PageSection>
  );
}

function useImage(wanted: string): { details?: ImageDetails; history?: ImageStep[]; error?: string } {
  const { docker } = useEngine();
  const { images, known } = useLists();
  const ready = known.has('image');
  const [state, setState] = useState<{ details?: ImageDetails; history?: ImageStep[]; error?: string }>({});
  // After a pull, the same name can mean another image.
  const id = images.find(({ Id, RepoTags }) => RepoTags?.includes(wanted) || Id === wanted || Id.startsWith(`sha256:${wanted}`))?.Id;
  useEffect(() => {
    if (!ready) return;
    const stopped = new AbortController();
    const { signal } = stopped;
    Promise.all([docker.images.inspect(wanted, { signal }), docker.images.history(wanted, { signal })]).then(
      ([details, history]) => setState({ details, history }),
      (error) => signal.aborted || setState({ error: messageOf(error) }),
    );
    return () => stopped.abort();
  }, [docker, wanted, id, ready]);
  return state;
}
