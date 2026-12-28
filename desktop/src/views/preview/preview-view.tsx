import { useEffect, useMemo, useRef, useState } from 'react';
import type { ContainerDetails, ContainerSummary, OpenPort } from '@cauldron/api-client';
import { messageOf, nameOf, startContainer } from '@cauldron/shared';
import { localPort } from '../../../../machine/src/preview-address.ts';
import { useHost } from '../../host/host.ts';
import { readAddress, shortAddress } from '../../model/addresses.ts';
import { canPreview, isOnPc, previewBridgeAction } from '../../model/bridge.ts';
import { computer } from '../../model/computer.ts';
import { recorder, useEngine, useLists, useOperations, useOutside } from '../../model/engine.ts';
import { openPorts } from '../../model/ports.ts';
import { isIn } from '../../model/projects.ts';
import { statusOf } from '../../model/status.ts';
import { useCell } from '../../model/use-cell.ts';
import { useDetails } from '../../model/use-details.ts';
import type { Questions } from '../../protocol.ts';
import { Button, IconButton } from '../../ui/button.tsx';
import { Empty } from '../../ui/empty.tsx';
import { Field } from '../../ui/field.tsx';
import { showMenu } from '../../ui/menu.tsx';
import { Waiting } from '../../ui/progress.tsx';
import { StatusMark } from '../../ui/status.tsx';
import { StartPage } from '../operations/start-page.tsx';
import styles from './preview.module.css';
import { fixedPort, isListening, recoveryActions, recoveryTarget, stoppedCandidates } from './recovery.ts';
import { useApp } from './use-app.ts';

/** What a published port answers, in a small browser. */
export function PreviewView({ address: first, project, state }: { address: string; project?: string; state: unknown }) {
  const host = useHost();
  const { containers, starts, known } = useLists();
  const operations = useOperations();
  const isKnown = useCell(operations.supported) !== undefined;
  const starting = useCell(operations.shown).find((operation) => operation.project === project);
  /** Somebody wants to see it although it is not of this project. */
  const [isAnyone, setAnyone] = useState(false);
  /** The port of the project's app can belong to another container. That one would look as if the app had started. */
  const isWanted = (container: ContainerSummary, port: number) => !project || isAnyone || port !== localPort(first) || isIn(container, project);
  const outside = useOutside();
  const holders = openPorts(containers, outside);
  const holderOf = (port: number) => holders.find((open) => open.port === port && isWanted(open.container, port));
  const isWithinReach = (container: ContainerSummary, port: number) => canPreview(host.home, outside, container.Id, port);
  const [last, setLast] = useState(state as { address: string; container?: string } | undefined);
  const selected = localPort(last?.address ?? first) ?? 0;
  const source = holderOf(selected);
  const target = !starting && source && isWithinReach(source.container, selected) ? recoveryTarget(containers, host.place, project, source.container.Id) : undefined;
  const binding = fixedPort(outside?.ports, source, target);
  const quiet = useQuietPort(binding, binding && starts.get(binding.container), containers);
  const runOf = (port: number) => {
    if (port === quiet) return;
    const container = holderOf(port)?.container;
    return container && isWithinReach(container, port) ? `${container.Id} ${starts.get(container.Id) ?? 0}` : undefined;
  };
  const { frame, now, isLoading, isBlank, open, go } = useApp(last?.address ?? first, runOf);
  const { address, title } = now;
  const port = localPort(address) ?? 0;
  const publisher = holderOf(port)?.container;
  const stranger = publisher ? undefined : holders.find((open) => open.port === port)?.container;
  const onPc = !!publisher && isOnPc(outside, publisher.Id, port);
  const isOutOfReach = !!publisher && !isWithinReach(publisher, port);
  const noServer = !publisher || port === quiet;
  const bridgeAction = previewBridgeAction(outside);
  useEffect(() => host.title(title || shortAddress(address)), [host, title, address]);
  // A restored tab may have only an address. Keep the last publisher until the port changes.
  const owner = publisher?.Id ?? (last?.address && localPort(last.address) === port ? last.container : undefined);
  useEffect(() => {
    setLast({ address, container: owner });
    host.remember({ address, container: owner });
  }, [host, address, owner]);

  return (
    <div className={styles.view}>
      <nav className={styles.bar} aria-label="Preview">
        <IconButton icon="back" label="Back" disabled={!now.canGoBack} onClick={() => go('back')} />
        <IconButton icon="forward" label="Forward" disabled={!now.canGoForward} onClick={() => go('forward')} />
        <IconButton icon="reload" label="Reload" disabled={noServer || isOutOfReach} onClick={() => go('reload')} />
        <AddressField address={address} onOpen={open} />
        {publisher && <Publisher container={publisher} />}
        <IconButton icon="browse" label={onPc ? `Open localhost:${port}` : 'Open in Browser'} disabled={noServer || isOutOfReach} onClick={() => host.do({ action: 'browse', address, onPc })} />
        {!noServer && outside && !onPc && !isOutOfReach && <IconButton icon="bridge" label={`Allow ${computer} apps…`} onClick={() => host.do({ action: 'bridge', on: true })} />}
        {(isLoading || (isOutOfReach && outside === undefined)) && <Waiting label="Loading" />}
      </nav>
      <div className={styles.page}>
        {noServer && (starting ? (
          <StartPage operation={starting} files={project ? { volume: project, folder: '/' } : undefined} />
        ) : stranger ? (
          <Stranger container={stranger} project={project!} address={address} onOpen={() => setAnyone(true)} />
        ) : known.has('container') && isKnown && outside !== undefined && (
          <Nothing port={port} project={project} owner={owner} onOpen={open} />
        ))}
        {isOutOfReach && outside !== undefined && <OutOfReach connected={bridgeAction.action === 'open'} onOpen={() => host.do(bridgeAction)} />}
        {/* `outside` puts the app here. Whatever has to be above it is a popover. */}
        <iframe ref={frame} title={title || `App at ${shortAddress(address)}`} data-blank={isBlank || undefined} />
      </div>
    </div>
  );
}

/** Only an explicitly published port needs a machine subscription. Automatic forwards follow their listeners. */
function useQuietPort(binding: OpenPort | undefined, start: number | undefined, containers: readonly ContainerSummary[]) {
  const engine = useEngine();
  const latest = useRef(containers);
  latest.current = containers;
  const { container, port, hostPort } = binding ?? {};
  const key = binding && `${container} ${start} ${port} ${hostPort}`;
  const [quiet, setQuiet] = useState<string>();
  useEffect(() => {
    setQuiet(undefined);
    if (!container || !port) return;
    const { value, release } = engine.hold(recorder);
    const stop = value.latest.subscribe(() => {
      const listening = isListening(value.latest.get()?.machine.processes, container, port, latest.current);
      setQuiet(listening === false ? key : undefined);
    });
    return () => {
      stop();
      release();
    };
  }, [engine, container, port, key]);
  return quiet === key ? hostPort : undefined;
}

/** In place of the app of a project, if another container has its port. */
const Stranger = ({ container, project, address, onOpen }: { container: ContainerSummary; project: string; address: string; onOpen(): void }) => (
  <Empty
    title={`${shortAddress(address)} belongs to ${nameOf(container)}`}
    actions={
      <Button look="outlined" onClick={onOpen}>
        Open {nameOf(container)}
      </Button>
    }
  >
    <p>Not part of {project}</p>
  </Empty>
);

/** In place of the app. */
const OutOfReach = ({ connected, onOpen }: { connected: boolean; onOpen(): void }) => (
  <Empty
    title={connected ? 'Port unavailable' : 'cauldron-bridge required'}
    actions={
      <Button look="solid" icon="bridge" onClick={onOpen}>
        {connected ? 'Open Bridge' : `Allow ${computer} apps…`}
      </Button>
    }
  />
);

/** Says what is missing at a port, and how to get it. */
function Nothing({ port, project, owner, onOpen }: { port: number; project?: string; owner?: string; onOpen(address: string): void }) {
  const host = useHost();
  const { docker, cauldron } = useEngine();
  const { containers } = useLists();
  const target = recoveryTarget(containers, host.place, project, owner);
  const stopped = useMemo(() => stoppedCandidates(containers, owner), [containers, owner]);
  // The list only has the ports of containers that run.
  const details = useDetails(stopped);
  const missing = stopped.find(({ Id }) => publishes(details.get(Id), port));
  const others = openPorts(containers, useOutside()).filter((other) => other.port !== port).slice(0, 6);
  const start = (container: ContainerSummary) => void startContainer({ docker, cauldron }, container).catch((error) => host.do({ action: 'notify', kind: 'error', text: messageOf(error) }));
  return (
    <Empty
      title={target && !missing ? `No server listening on port ${port}` : `Nothing at localhost:${port}`}
      actions={
        missing ? (
          <Button look="solid" icon="start" onClick={() => start(missing)}>
            Start {nameOf(missing)}
          </Button>
        ) : target && stopped.every(({ Id }) => details.has(Id)) && (
          <Recovery key={`${port} ${target}`} container={target} />
        )
      }
    >
      {missing && <p>{nameOf(missing)} is stopped</p>}
      {others.length > 0 && (
        <ul className={styles.others}>
          {others.map(({ port, container }) => (
            <li key={port}>
              <a href={`http://localhost:${port}/`} onClick={(event) => (event.preventDefault(), onOpen(`http://localhost:${port}/`))}>
                localhost:{port}
              </a>{' '}
              {nameOf(container)}
            </li>
          ))}
        </ul>
      )}
    </Empty>
  );
}

function Recovery({ container }: { container: string }) {
  const host = useHost();
  const [tasks, setTasks] = useState<Questions['previewTasks']['answer']>();
  useEffect(() => {
    let active = true;
    void host.ask('previewTasks', { container }).then(
      (answer) => { if (active) setTasks(answer); },
      (error) => { if (active) host.do({ action: 'notify', kind: 'error', text: messageOf(error) }); },
    );
    return () => { active = false; };
  }, [host, container]);
  return recoveryActions(container, tasks).map(({ label, action }, index) => (
    <Button key={label} look={index === 0 ? 'solid' : 'outlined'} icon={action.action === 'terminal' ? 'terminal' : 'start'} onClick={() => host.do(action)}>
      {label}
    </Button>
  ));
}

const publishes = (details: ContainerDetails | undefined, port: number) =>
  Object.entries(details?.HostConfig.PortBindings ?? {}).some(([target, bindings]) => target.endsWith('/tcp') && bindings?.some(({ HostPort }) => Number(HostPort) === port));

function AddressField({ address, onOpen }: { address: string; onOpen(address: string): void }) {
  const input = useRef<HTMLInputElement>(null);
  /** Undefined while nobody types. */
  const [text, setText] = useState<string>();
  const [problem, setProblem] = useState<string>();
  const change = (next: string | undefined) => {
    setText(next);
    setProblem(undefined);
  };
  const open = (next: string) => {
    change(undefined);
    input.current?.blur();
    onOpen(next);
  };
  const enter = () => {
    const wanted = readAddress(text ?? address, address);
    if (!wanted) setProblem('Not an address');
    else if (localPort(wanted) === null) setProblem('Only localhost, for containers');
    else open(wanted);
  };
  return (
    <div className={styles.address}>
      <Field
        ref={input}
        aria-label="Address"
        value={text ?? shortAddress(address)}
        problem={problem}
        onChange={change}
        onFocus={(event) => event.currentTarget.select()}
        onBlur={() => change(undefined)}
        onKeyDown={(event) => {
          if (event.key === 'Enter') enter();
          else if (event.key === 'Escape') change(undefined);
        }}
      />
      {problem && (
        <p ref={showAbove} popover="manual" className={styles.problem} role="alert">
          {problem}
        </p>
      )}
      <PortsButton address={address} onOpen={open} />
    </div>
  );
}

/** The app covers everything that is not a popover. */
const showAbove = (element: HTMLElement | null) => element?.showPopover();

function PortsButton({ address, onOpen }: { address: string; onOpen(address: string): void }) {
  const ports = openPorts(useLists().containers, useOutside());
  if (ports.length === 0) return null;
  return (
    <IconButton
      icon="down"
      label="Open Ports"
      small
      className={styles.ports}
      onClick={(event) =>
        showMenu(
          ports.map(({ port, container }) => ({ label: `localhost:${port}`, detail: nameOf(container), checked: port === localPort(address), run: () => onOpen(`http://localhost:${port}/`) })),
          event.currentTarget,
        )
      }
    />
  );
}

/** Leads from the app to its logs. */
function Publisher({ container }: { container: ContainerSummary }) {
  const host = useHost();
  return (
    <button type="button" className={styles.publisher} data-tip="Show Logs" onClick={() => host.do({ action: 'open', view: 'container', params: { container: container.Id, tab: 'logs' } })}>
      <StatusMark status={statusOf(container)} />
      <span>{nameOf(container)}</span>
    </button>
  );
}
