import type { ContainerDetails, ContainerSummary } from '@cauldron/api-client';
import { consoleOf, imageOf, nameOf } from '@cauldron/shared';
import { useCallback, type ReactNode } from 'react';
import { useHost, type Host } from '../../host/host.ts';
import type { Outside } from '../../model/bridge.ts';
import { useMachine, useOutside, useRecorder, useRuns } from '../../model/engine.ts';
import { ago, counted, memory, percent } from '../../model/format.ts';
import { isInTheMaking, isSpare, markOfItem, purposeOf, statusOfItem, type Item } from '../../model/items.ts';
import { doingOf, partsOf } from '../../model/making.ts';
import { futurePorts, shownPorts } from '../../model/ports.ts';
import { isOomEnded, stateWords, statusOf } from '../../model/status.ts';
import { useSpare, type SpareControl } from '../../model/use-spare.ts';
import { IconButton } from '../../ui/button.tsx';
import { Flames } from '../../ui/flames.tsx';
import { Mark } from '../../ui/mark.tsx';
import type { MenuEntry } from '../../ui/menu.tsx';
import { StatusMark } from '../../ui/status.tsx';
import { changeEntry } from '../change/change-entry.ts';
import { toBrowse, toShow } from '../port-link.tsx';
import { useCarefulControl } from './ending-question.tsx';
import { Tick } from './picked.tsx';
import { PortList, Ports } from './ports.tsx';
import { Fold, Making, Row } from './row.tsx';
import styles from './rows.module.css';
import { useOffer, type Picks } from './use-picks.ts';

interface ContainerRowProps {
  item: Item;
  /** The details follow a moment after the list. */
  details: ContainerDetails | undefined;
  now: number;
  /** When its project has begun to make it. Without that, a failure says how long ago it was. */
  began?: number;
  level?: 1 | 2;
  isChosen?: boolean;
  /** Shows or hides what it writes while it is made. Without it, there is only its page. */
  onToggle?(): void;
  below?: ReactNode;
  /** For one that belongs to no project. */
  alone?: Alone;
}

export interface Alone {
  /** Whether it shows how to get to it. */
  isOpen: boolean;
  onFold(): void;
  picks: Picks | undefined;
  /** For one that is not there yet, or that waits for somebody. */
  onCancel?(): void;
  /** Asks first if something would be lost. */
  onRemove(): void;
}

export function ContainerRow({ item, details, now, began, level, isChosen, onToggle, below, alone }: ContainerRowProps) {
  const host = useHost();
  const outside = useOutside();
  const { container, plan, name } = item;
  const control = useCarefulControl(container ?? NONE);
  const spareControl = useSpare(item);
  const isCauldron = !!useRuns()?.isSupported;
  useOffer(alone?.picks, item.id, control.run);
  // Without a project, only Docker can start it.
  const spare = isSpare(item) && item.project ? spareControl : undefined;
  const { text, note } = purposeOf(item);
  const mark = markOfItem(item);
  const full = container && nameOf(container);
  /** What its project says is worth more than what Docker says, until it runs. */
  const isMade = !!plan && !spare && (isInTheMaking(item) || plan.state === 'failed' || !container);
  const open = (apart: boolean) => {
    if (!container || (isMade && onToggle)) return onToggle?.();
    if (apart) return host.do({ action: 'work', container: container.Id, apart });
    if (alone) return alone.onFold();
    host.do({ action: 'open', view: 'container', params: { container: container.Id } });
  };
  return (
    <Row
      id={item.id}
      level={level}
      isChosen={isChosen}
      isOpen={alone && container && !isMade ? alone.isOpen : undefined}
      lead={
        <>
          {alone?.picks && !isMade && <Tick id={item.id} name={name} picks={alone.picks} />}
          {alone && container && !isMade && <Fold isOpen={alone.isOpen} label={alone.isOpen ? `Hide the details of ${name}` : `Show the details of ${name}`} onFold={alone.onFold} />}
          <StatusMark status={statusOfItem(item)} />
        </>
      }
      name={<span data-tip={full !== name ? full : undefined}>{name}</span>}
      about={
        <>
          {mark && <Mark mark={mark} />}
          <span data-tip={note}>{plan ? text : container && imageOf(container)}</span>
        </>
      }
      onOpen={open}
      actions={container && !isMade && <Actions container={container} control={control} onRemove={alone?.onRemove} />}
      start={
        alone?.onCancel ? (
          <IconButton icon="close" label={plan?.state === 'failed' ? 'Close' : 'Cancel'} data-stays="" onClick={alone.onCancel} />
        ) : spare ? (
          <IconButton icon="start" label={`Start ${name}`} disabled={spare.isStarting} data-stays="" onClick={() => void spare.start()} />
        ) : (
          container && !isMade && container.State !== 'removing' && <StartOrStop container={container} control={control} />
        )
      }
      menu={container && !(alone && isMade) ? () => menuOf({ container, details, control, host, outside, spare, remove: alone?.onRemove, isCauldron }) : undefined}
      below={control.question ? <>{control.question}{below}</> : below}
    >
      {isMade ? (
        <Made item={item} now={now} began={began} />
      ) : spare ? (
        <Spare item={item} details={details} now={now} control={spare} />
      ) : (
        container && <Numbers container={container} details={details} now={now} waits={statusOfItem(item) === 'asks'} />
      )}
    </Row>
  );
}

/** Nothing can be done with a container that is not there yet. */
const NONE = { Id: '', Names: [], Labels: {} };

type Control = ReturnType<typeof useCarefulControl>;

function Made({ item, now, began }: { item: Item; now: number; began: number | undefined }) {
  const { plan, container, heldBy } = item;
  const { state, since, dockerfile } = plan!;
  const time = () => {
    // How long it has taken is only worth something while the others go on.
    if (state === 'failed' && began === undefined) return ago(now - since);
    if (state === 'failed') return (dockerfile || container) && since - began! >= 1000 ? counted(since - began!) : undefined;
    // Nobody counts how long something waits.
    return state === 'working' && began !== undefined ? counted(now - began) : undefined;
  };
  return <Making parts={partsOf(plan!)} text={heldBy ? `waits for ${heldBy}` : doingOf(plan!)} time={time()} state={state === 'waiting' && statusOfItem(item) === 'asks' ? 'asks' : state} />;
}

/** What wci says if somebody has stopped it. The page knows when. */
const STOPPED = 'stopped';

/** It is right that it does not run. Its ports are links already, and start it. */
function Spare({ item: { container, plan }, details, now, control: { isStarting, start } }: { item: Item; details: ContainerDetails | undefined; now: number; control: SpareControl }) {
  // It is ready again after each start of its project, whatever has happened to it before.
  const isStopped = plan!.text === STOPPED && container?.State === 'exited';
  return (
    <>
      <span role="gridcell">{container && <PortList ports={futurePorts(container, details)} start={start} />}</span>
      <span role="gridcell" />
      <span role="gridcell" className={styles.number} />
      <span role="gridcell" className={styles.number} />
      <span role="gridcell" className={styles.state} data-cut>
        {isStarting ? 'starts' : isStopped ? stateWords(statusOf(container), details?.State, now) : plan!.text}
      </span>
    </>
  );
}

function Numbers({ container, details, now, waits }: { container: ContainerSummary; details: ContainerDetails | undefined; now: number; waits: boolean }) {
  const { Id, State } = container;
  const recorder = useRecorder();
  const cpu = useMachine((picture) => picture?.containers.get(Id)?.cpu);
  const used = useMachine((picture) => picture?.containers.get(Id)?.memory);
  const series = useCallback(() => [recorder.seriesOf(Id)?.cpu], [recorder, Id]);
  const disk = useMachine((picture) => picture?.machine.waitsFor);
  const browser = useMachine((picture) => picture?.containers.get(Id)?.waitsFor);
  const status = statusOf(container);
  const runs = State === 'running';
  const waitsFor = status === 'removing' ? disk && `the disk is ${disk}` : browser;
  const limit = details?.HostConfig?.Memory && details.HostConfig.Memory > 0 ? details.HostConfig.Memory : undefined;
  const memoryTip = limit ? (used !== undefined ? `${memory(used)} of ${memory(limit)} limit` : `${memory(limit)} limit`) : undefined;
  const stateTip = details && isOomEnded(details.State) && details.State.MemoryLimit ? memoryTip : undefined;
  return (
    <>
      {waitsFor ? (
        <span role="gridcell" className={styles.waits} data-cut>
          {waitsFor}
        </span>
      ) : (
        <>
          <span role="gridcell">
            <Ports containers={[container]} />
          </span>
          <span role="gridcell">{runs && cpu !== undefined && <Flames recorder={recorder} series={series} width={59} />}</span>
          <span role="gridcell" className={styles.number}>
            {runs && cpu !== undefined && percent(cpu)}
          </span>
          <span role="gridcell" className={styles.number} title={runs ? memoryTip : undefined}>
            {runs && used !== undefined && memory(used)}
          </span>
        </>
      )}
      <span
        role="gridcell"
        className={styles.state}
        data-uptime={status === 'running' && !waits ? '' : undefined}
        data-tone={waits ? 'ask' : status === 'failed' || status === 'unhealthy' ? 'loud' : undefined}
        data-cut
        title={stateTip}
      >
        {waits ? 'needs input' : stateWords(status, details?.State, now)}
      </span>
    </>
  );
}

/** Opens `psql` and the like, for a container with a database. */
const openConsole = (container: ContainerSummary, host: Host) => {
  const console = consoleOf(container);
  return console && { label: `Open ${console.name}`, run: () => host.do({ action: 'terminal', container: container.Id, command: console.command, name: console.name }) };
};

function StartOrStop({ container: { State, Doing }, control: { doing, isBlocked, run } }: { container: ContainerSummary; control: Control }) {
  const isBusy = isBlocked || !!Doing;
  if (State === 'running') return <IconButton icon="stop" label={doing === 'stop' || Doing === 'stopping' ? 'Stopping' : 'Stop'} disabled={isBusy} data-stays="" onClick={() => run('stop')} />;
  return <IconButton icon="start" label="Start" disabled={isBusy} data-stays="" onClick={() => run('start')} />;
}

function Actions({ container, control: { doing, isBlocked, run }, onRemove }: { container: ContainerSummary; control: Control; onRemove: (() => void) | undefined }) {
  const host = useHost();
  const { Id, State } = container;
  const runs = State === 'running';
  const database = openConsole(container, host);
  return (
    <>
      {onRemove && <IconButton icon="remove" label="Remove…" onClick={onRemove} />}
      {runs && database && <IconButton icon="volume" label={database.label} onClick={database.run} />}
      {runs && <IconButton icon="terminal" label="Terminal" onClick={() => host.do({ action: 'terminal', container: Id })} />}
      <IconButton icon="logs" label="Logs" onClick={() => host.do({ action: 'open', view: 'container', params: { container: Id, tab: 'logs' } })} />
      {runs && <IconButton icon="restart" label={doing === 'restart' ? 'Restarting' : 'Restart'} disabled={isBlocked} data-stays={doing === 'restart' ? '' : undefined} onClick={() => run('restart')} />}
    </>
  );
}

interface MenuParts {
  container: ContainerSummary;
  details: ContainerDetails | undefined;
  control: Control;
  host: Host;
  outside: Outside;
  spare: SpareControl | undefined;
  /** Without it, the editor asks. */
  remove: (() => void) | undefined;
  isCauldron: boolean;
}

function menuOf({ container, details, control: { run, copyAs }, host, outside, spare, remove, isCauldron }: MenuParts): MenuEntry[] {
  const { Id, State, Doing, Image } = container;
  const stopped = State !== 'running' && 'Not running';
  const websites = shownPorts([container], outside).filter(({ protocol }) => protocol === 'tcp');
  const database = openConsole(container, host);
  const open = (tab?: 'logs' | 'processes' | 'statistics' | 'configuration') => host.do({ action: 'open', view: 'container', params: { container: Id, ...(tab && { tab }) } });
  return [
    { label: 'Open', icon: 'files', disabled: stopped, run: () => host.do({ action: 'work', container: Id }) },
    { label: 'Logs', icon: 'logs', run: () => open('logs') },
    ...(database ? [{ ...database, icon: 'volume', disabled: stopped } satisfies MenuEntry] : []),
    { label: 'Terminal', icon: 'terminal', disabled: stopped, run: () => host.do({ action: 'terminal', container: Id }) },
    { label: 'Files', icon: 'folder', run: () => host.do({ action: 'files', container: Id, path: details?.Config.WorkingDir || undefined }) },
    { label: 'Configuration', icon: 'settings', run: () => open('configuration') },
    ...websites.flatMap((port): MenuEntry[] => {
      const browse = toBrowse(port, outside);
      return [
        { label: `Open localhost:${port.port}`, icon: 'preview', run: () => host.do(toShow(port)) },
        ...(browse ? [{ label: `Open localhost:${port.port} in Browser`, icon: 'browse', run: () => host.do(browse) } satisfies MenuEntry] : []),
      ];
    }),
    null,
    stopped ? { label: 'Start', icon: 'start', disabled: State === 'removing' && 'Being removed', run: () => void (spare ? spare.start() : run('start')) } : Doing ? { label: 'Kill', icon: 'stop', run: () => void run('kill') } : { label: 'Stop', icon: 'stop', run: () => void run('stop') },
    { label: 'Restart', icon: 'restart', run: () => void run('restart') },
    null,
    // A real Docker cannot do it, and a project has a file for that.
    ...(isCauldron ? changeEntry(container, details, host) : []),
    { label: 'Duplicate…', icon: 'plus', run: () => host.do({ action: 'open', view: 'run', params: { container: Id } }) },
    { label: 'Copy as docker run', icon: 'copy', run: () => void copyAs('command') },
    { label: 'Copy as Compose', icon: 'copy', run: () => void copyAs('compose') },
    { label: 'Show Image', icon: 'image', run: () => host.do({ action: 'open', view: 'image', params: { image: Image } }) },
    { label: 'Copy ID', icon: 'copy', run: () => host.do({ action: 'copy', text: Id }) },
    null,
    { label: 'Remove…', icon: 'remove', run: remove ?? (() => host.do({ action: 'remove', kind: 'container', id: Id })) },
  ];
}
