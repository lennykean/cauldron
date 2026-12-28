// How to get to a container without a project: what people look for right after something runs.

import type { ContainerDetails, ContainerSummary, ImageDetails } from '@cauldron/api-client';
import { useEffect, useMemo, useState } from 'react';
import { useHost } from '../../host/host.ts';
import { isTaken, stageOf } from '../../model/bridge.ts';
import { computer } from '../../model/computer.ts';
import { useEngine, useOutside } from '../../model/engine.ts';
import { listed, type Project } from '../../model/items.ts';
import { isSecret } from '../../model/password.ts';
import { futurePorts, isWebsite, publishedPorts, type PublishedPort } from '../../model/ports.ts';
import { commandText, fromContainer, type Pair, type RunOptions } from '../../model/run-options.ts';
import { whyMoved, type Around } from '../../model/run-plan.ts';
import { useListening } from '../../model/use-listening.ts';
import { Button } from '../../ui/button.tsx';
import { classes } from '../../ui/classes.ts';
import { CopyButton } from '../../ui/copy.tsx';
import { GivenValue } from '../../ui/given-value.tsx';
import { toBrowse, toShow } from '../port-link.tsx';
import { placesOf } from '../../model/inner-data.ts';
import { FromContainers } from './from-containers.tsx';
import { Line } from './reach-line.tsx';
import styles from './rows.module.css';

interface ReachProps {
  container: ContainerSummary;
  details: ContainerDetails;
  around: Around;
  /** They can use it, too. */
  projects: readonly Project[];
}

export function Reach({ container, details, around, projects }: ReachProps) {
  const host = useHost();
  const { Id, State } = container;
  const options = useOptionsOf(details);
  const command = options && commandText(options, Infinity, 'docker');
  const runs = State === 'running';
  const all = useListening((runs ? publishedPorts([container]) : futurePorts(container, details)).filter(({ protocol }) => protocol === 'tcp'));
  const ports = all.filter(({ isQuiet }) => !isQuiet);
  const websites = ports.filter(isWebsite);
  const others = ports.filter((port) => !isWebsite(port));
  const quiet = all.filter(({ isQuiet }) => isQuiet);
  const volumes = details.Mounts.flatMap(({ Type, Name }) => (Type === 'volume' && Name && !/^[0-9a-f]{64}$/.test(Name) ? Name : []));
  const props = { container, around, options };
  return (
    <dl className={classes(styles.below, styles.reach)}>
      {websites.length > 0 && <Addresses {...props} title="URL" ports={websites} runs={runs} />}
      {others.length > 0 && <Addresses {...props} title="Address" ports={others} runs={runs} />}
      {others.length > 0 && <Apps container={container} port={others[0]!} />}
      {quiet.length > 0 && (
        <Line title="Unused ports">
          <span className={styles.soft} data-tip="Named by the image, but nothing listens">
            {listed(quiet.map(({ inside }) => String(inside)))}
          </span>
        </Line>
      )}
      <Line title="Open">
        <Button link disabled={!runs} onClick={() => host.do({ action: 'terminal', container: Id })}>
          Terminal
        </Button>
        <Button link disabled={!runs} onClick={() => host.do({ action: 'files', container: Id, path: details.Config.WorkingDir || undefined })}>
          Files
        </Button>
        <Button link onClick={() => host.do({ action: 'open', view: 'container', params: { container: Id, tab: 'logs' } })}>
          Logs
        </Button>
      </Line>
      {runs && <FromContainers container={container} port={ports[0]} projects={projects} />}
      {options?.environment.map((pair) => <Given key={pair.name} {...pair} />)}
      {volumes.length > 0 && (
        <Line title={volumes.length > 1 ? 'Volumes' : 'Volume'}>
          {volumes.map((volume) => (
            <Button key={volume} link tip="Stays when the container is removed" onClick={() => host.do({ action: 'open', view: 'volume', params: { volume } })}>
              {volume}
            </Button>
          ))}
        </Line>
      )}
      {volumes.length === 0 && <InnerData id={Id} runs={runs} />}
      {options && command && (
        <Line title="Command">
          <span className={classes(styles.mono, styles.soft)} data-cut>
            {commandText(withoutSecrets(options), Infinity, 'docker')}
          </span>
          <CopyButton small label="Copy with secrets" text={command} />
        </Line>
      )}
    </dl>
  );
}

const LOOKS_AGAIN_AFTER = 10_000;

/** Without a volume, nothing says that its data goes with it. */
function InnerData({ id, runs }: { id: string; runs: boolean }) {
  const { docker } = useEngine();
  const [places, setPlaces] = useState<string[]>([]);
  useEffect(() => {
    const stopped = new AbortController();
    const look = () => docker.containers.changes(id, { signal: stopped.signal }).then((changes) => setPlaces(placesOf(changes)), () => {});
    void look();
    // Many programs only begin to write when somebody uses them.
    const timer = runs ? setInterval(() => void look(), LOOKS_AGAIN_AFTER) : undefined;
    return () => (stopped.abort(), clearInterval(timer));
  }, [docker, id, runs]);
  if (places.length === 0) return null;
  return (
    <Line title="Data">
      <span className={styles.mono}>{places.join(', ')}</span>
      <span className={styles.soft}>no volume, lost with the container</span>
    </Line>
  );
}

/** What `docker run` was told. The rest is from the image. */
function useOptionsOf(details: ContainerDetails): RunOptions | undefined {
  const { docker } = useEngine();
  const [image, setImage] = useState<ImageDetails | null>();
  useEffect(() => {
    const stopped = new AbortController();
    docker.images.inspect(details.Image, { signal: stopped.signal }).then(setImage, () => stopped.signal.aborted || setImage(null));
    return () => stopped.abort();
  }, [docker, details.Image]);
  return useMemo(() => (image === undefined ? undefined : fromContainer(details, image ?? undefined)), [details, image]);
}

const withoutSecrets = (options: RunOptions): RunOptions => ({ ...options, environment: options.environment.map(({ name, value }) => ({ name, value: isSecret(name) ? '…' : value })) });

interface AddressesProps {
  title: string;
  ports: PublishedPort[];
  runs: boolean;
  container: ContainerSummary;
  around: Around;
  options: RunOptions | undefined;
}

function Addresses({ title, ports, runs, container, around, options }: AddressesProps) {
  const host = useHost();
  const outside = useOutside();
  const others = { ...around, containers: around.containers.filter(({ Id }) => Id !== container.Id) };
  const moved = ports.flatMap(({ port, inside }) => whyMoved({ outside: String(port), inside: String(inside) }, others) ?? []);
  const isPage = isWebsite(ports[0]!);
  const browse = toBrowse(ports[0]!, outside);
  const hub = hubPageOf(options?.image);
  return (
    <Line title={title}>
      {ports.map((port) => {
        const address = `localhost:${port.port}`;
        return (
          <span key={port.port} className={styles.address}>
            {isPage && runs ? (
              <Button link onClick={() => host.do(toShow(port))}>
                {address}
              </Button>
            ) : (
              <strong className={styles.mono}>{address}</strong>
            )}
            <CopyButton small label={`Copy ${address}`} text={isPage ? `http://${address}/` : address} />
          </span>
        );
      })}
      {moved.length > 0 && <span className={styles.soft}>{moved.join(', ')}</span>}
      {isPage ? (
        runs &&
        browse && (
          <Button link onClick={() => host.do(browse)}>
            New tab
          </Button>
        )
      ) : (
        hub && (
          <Button link tip="On Docker Hub, with how to log in" onClick={() => host.do({ action: 'browse', address: hub })}>
            Image docs
          </Button>
        )
      )}
    </Line>
  );
}

/** Where people read how an image is used. Other registries have no such page. */
function hubPageOf(image = ''): string | undefined {
  const name = image.replace(/@.*$/, '').replace(/:[\w.-]+$/, '').replace(/^docker\.io\/(library\/)?/, '');
  if (/^[\w.-]+$/.test(name)) return `https://hub.docker.com/_/${name}`;
  return /^[\w-]+\/[\w.-]+$/.test(name) ? `https://hub.docker.com/r/${name}` : undefined;
}

/** A tab of a browser cannot be reached from outside without cauldron-bridge. */
function Apps({ container, port: { port } }: { container: ContainerSummary; port: PublishedPort }) {
  const host = useHost();
  const outside = useOutside();
  // A real Docker opens its ports for them anyway.
  if (!outside) return null;
  const isOn = stageOf(outside.bridge) === 'on';
  return (
    <Line title={`${computer} apps`}>
      {!isOn && (
        <Button link tip={`For database tools and other programs on this ${computer}`} onClick={() => host.do({ action: 'open', view: 'bridge', params: {} })}>
          Allow…
        </Button>
      )}
      {isOn && <span className={styles.soft}>{isTaken(outside, container.Id, port) ? `Port ${port} is taken by another program on this ${computer}` : 'Allowed'}</span>}
    </Line>
  );
}

/** A variable that somebody has set. */
const Given = ({ name, value }: Pair) => (
  <Line title={name} mono>
    <GivenValue name={name} value={value} className={styles.mono} />
  </Line>
);
