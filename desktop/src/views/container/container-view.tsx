import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { imageOf, markOf, nameOf } from '@cauldron/shared';
import type { ContainerDetails, ContainerSummary } from '@cauldron/api-client';
import { useHost } from '../../host/host.ts';
import { refusals, stageOf } from '../../model/bridge.ts';
import { Cell } from '../../model/cell.ts';
import { computer } from '../../model/computer.ts';
import { useEngine, useMachine, useOutside, useRecorder, useRuns } from '../../model/engine.ts';
import { duration, memory, percent, shortId } from '../../model/format.ts';
import { openPorts, portWords, shownPorts } from '../../model/ports.ts';
import { Statistics } from '../../model/statistics.ts';
import { exitWords, isRunning, isUnderWay, statusOf, statusWords } from '../../model/status.ts';
import { useContainer } from '../../model/use-container.ts';
import { useNow } from '../../model/use-now.ts';
import type { Action, ContainerTab } from '../../protocol.ts';
import { Button, IconButton } from '../../ui/button.tsx';
import { Empty } from '../../ui/empty.tsx';
import { Flames } from '../../ui/flames.tsx';
import { Icon } from '../../ui/icon.tsx';
import { showMenu } from '../../ui/menu.tsx';
import { Waiting } from '../../ui/progress.tsx';
import { StatusMark } from '../../ui/status.tsx';
import { Tabs } from '../../ui/tabs.tsx';
import { PortLink, toShow } from '../port-link.tsx';
import { ConfigurationTab } from './configuration-tab.tsx';
import { useCarefulControl } from '../containers/ending-question.tsx';
import rows from '../containers/rows.module.css';
import { Mark } from '../../ui/mark.tsx';
import styles from './container.module.css';
import type { LogLook } from '../logs/log-panel.tsx';
import { changeEntry } from '../change/change-entry.ts';
import { Keeps } from '../space/keeps.tsx';
import { LogsTab } from './logs-tab.tsx';
import { ProcessesTab } from './processes-tab.tsx';
import { StatisticsTab } from './statistics-tab.tsx';

interface Remembered {
  tab: ContainerTab;
  logs: LogLook;
}

const FIRST_TIME: Remembered = { tab: 'logs', logs: { times: false, wrap: true } };

export function ContainerView({ container: wanted, tab: wantedTab, state }: { container: string; tab?: ContainerTab; state: unknown }) {
  const host = useHost();
  const outside = useOutside();
  const { summary, details, starts, gone } = useContainer(wanted);
  const remembered = useMemo(() => ({ ...FIRST_TIME, ...(state as Partial<Remembered> | undefined) }), []);
  const [tab, setTab] = useState(wantedTab ?? remembered.tab);
  const look = useMemo(() => new Cell(remembered.logs), []);
  useEffect(() => {
    const remember = () => host.remember({ tab, logs: look.get() } satisfies Remembered);
    remember();
    return look.subscribe(remember);
  }, [host, tab, look]);
  useEffect(() => wantedTab && setTab(wantedTab), [wantedTab]);
  const statistics = useStatistics(summary?.Id);
  const name = summary && nameOf(summary);
  useEffect(() => {
    if (name) host.title(name);
  }, [host, name]);

  if (!summary) return gone ? <Empty title={`No container ${wanted}`}>Removed or renamed</Empty> : <Waiting />;
  return (
    <div className={styles.view}>
      <Header summary={summary} details={details} gone={gone} />
      {details && !gone && <Refused container={summary} since={details.State.StartedAt} />}
      <div className={styles.bar}>
        <Tabs
          label="Container"
          chosen={tab}
          onChoose={setTab}
          tabs={[
            { id: 'logs', label: 'Logs' },
            { id: 'processes', label: 'Processes' },
            { id: 'statistics', label: 'Statistics' },
            { id: 'configuration', label: 'Configuration' },
          ]}
        />
        {summary.State === 'running' && !gone && <LoadNow id={summary.Id} />}
      </div>
      <div role="tabpanel" className={styles.panel}>
        {!details && <Waiting />}
        {details && tab === 'logs' && <LogsTab key={details.Id} details={details} starts={starts} look={look} onLink={(address) => host.do(whereTo(address, summary, outside))} />}
        {details && tab === 'processes' && <ProcessesTab details={details} />}
        {details && tab === 'statistics' && <StatisticsTab details={details} statistics={statistics} />}
        {details && tab === 'configuration' && <ConfigurationTab details={details} />}
      </div>
    </div>
  );
}

/** Begins with the view, and not with the tab, so that there is something to see when somebody opens the tab. */
function useStatistics(id: string | undefined): Statistics {
  const { docker } = useEngine();
  const statistics = useMemo(() => new Statistics(), [id]);
  useEffect(() => {
    if (!id) return;
    const stopped = new AbortController();
    void statistics.follow(docker, id, stopped.signal);
    return () => stopped.abort();
  }, [docker, id, statistics]);
  return statistics;
}

function Header({ summary, details, gone }: { summary: ContainerSummary; details: ContainerDetails | undefined; gone: boolean }) {
  const host = useHost();
  const outside = useOutside();
  const { doing, run, isBlocked, question } = useCarefulControl(summary);
  // A real Docker cannot change a container.
  const isCauldron = !!useRuns()?.isSupported;
  const status = statusOf(summary);
  const mark = markOf(summary);
  // While it stops, there is still something to end.
  const runs = (isRunning(status) || (isUnderWay(status) && summary.State === 'running')) && !gone;
  const stopping = doing === 'stop' || doing === 'restart' || (!!summary.Doing && summary.State === 'running');
  const files = (
    <Button icon="files" onClick={() => host.do({ action: 'files', container: summary.Id })}>
      Files
    </Button>
  );
  return (
    <>
      <header className={styles.header}>
        <div className={styles.name}>
          <StatusMark status={gone ? 'exited' : status} size={13} />
          <h1>{nameOf(summary)}</h1>
          {mark && <Mark mark={mark} />}
        </div>
        <div className={styles.actions}>
          {runs && (
            <>
              <Button icon="terminal" onClick={() => host.do({ action: 'terminal', container: summary.Id })}>
                Terminal
              </Button>
              {files}
              <Button icon="restart" disabled={isBlocked || stopping} onClick={() => run('restart')}>
                {doing === 'restart' ? 'Restarting…' : 'Restart'}
              </Button>
              {/* A program can take ten seconds to end. Whoever does not want to wait can end it at once. */}
              <Button icon="stop" look="outlined" disabled={isBlocked && !stopping} onClick={() => run(stopping ? 'kill' : 'stop')} tip={stopping ? 'Ends the program at once' : undefined}>
                {stopping ? 'Kill' : 'Stop'}
              </Button>
            </>
          )}
          {!runs && !gone && (
            <>
              {files}
              <Button icon="start" look="solid" disabled={isBlocked || !!summary.Doing || summary.State === 'restarting' || summary.State === 'removing'} onClick={() => run('start')}>
                {doing === 'start' ? 'Starting…' : 'Start'}
              </Button>
            </>
          )}
          <IconButton
            icon="more"
            label="More"
            onClick={(event) =>
              showMenu(
                [
                  ...(isCauldron && !gone ? changeEntry(summary, details, host) : []),
                  { label: 'Duplicate…', icon: 'plus', disabled: gone && 'Removed', run: () => host.do({ action: 'open', view: 'run', params: { container: summary.Id } }) },
                  { label: 'Copy ID', icon: 'copy', detail: shortId(summary.Id), run: () => host.do({ action: 'copy', text: summary.Id }) },
                  null,
                  { label: 'Kill', icon: 'close', disabled: !runs && 'Not running', run: () => run('kill') },
                  { label: 'Remove…', icon: 'remove', disabled: gone && 'Removed', run: () => host.do({ action: 'remove', kind: 'container', id: summary.Id }) },
                ],
                event.currentTarget,
              )
            }
          />
        </div>
        <div className={styles.meta}>
          <State summary={summary} details={details} gone={gone} />
          <button type="button" className={styles.link} onClick={() => host.do({ action: 'open', view: 'image', params: { image: summary.Image } })}>
            <Icon name="image" size={14} />
            {imageOf(summary)}
          </button>
          {shownPorts([summary], outside).map((port) => (
            <PortLink key={portWords(port)} port={port} />
          ))}
          {!gone && <ToPc container={summary} />}
          {!gone && <Keeps of={`container:${summary.Id}`} find={nameOf(summary)} />}
        </div>
      </header>
      {question && <div className={rows.rows}>{question}</div>}
    </>
  );
}

function State({ summary, details, gone }: { summary: ContainerSummary; details: ContainerDetails | undefined; gone: boolean }) {
  const now = useNow();
  const status = statusOf(summary);
  if (gone) return <span>Removed</span>;
  if (!details) return <span>{statusWords[status]}</span>;
  const { State } = details;
  if (isRunning(status)) return <span>{`${statusWords[status]} for ${duration(now - Date.parse(State.StartedAt))}`}</span>;
  if (status !== 'exited' && status !== 'failed') return <span>{statusWords[status]}</span>;
  return <span className={status === 'failed' ? styles.failed : undefined}>{State.EndedBy === 'engine' && !State.Error ? exitWords(State) : `${exitWords(State)}, ${duration(now - Date.parse(State.FinishedAt))} ago`}</span>;
}

function LoadNow({ id }: { id: string }) {
  const recorder = useRecorder();
  const known = useSyncExternalStore(recorder.supported.subscribe, recorder.supported.get);
  const cpu = useMachine((picture) => picture?.containers.get(id)?.cpu);
  const used = useMachine((picture) => picture?.containers.get(id)?.memory);
  const series = useMemo(() => () => [recorder.seriesOf(id)?.cpu], [recorder, id]);
  if (!known || cpu === undefined) return null;
  return (
    <div className={styles.load}>
      <span>CPU</span>
      <Flames recorder={recorder} series={series} />
      <output className={styles.cpu}>{percent(cpu)}</output>
      <span>Memory</span>
      <output className={styles.memory}>{memory(used ?? 0)}</output>
    </div>
  );
}

/** Leads to cauldron-bridge, which opens the ports for all programs of this PC. */
function ToPc({ container }: { container: ContainerSummary }) {
  const host = useHost();
  const outside = useOutside();
  const stage = stageOf(outside?.bridge);
  if (!outside || stage === 'on' || shownPorts([container], outside).length === 0) return null;
  return (
    <button type="button" className={styles.link} data-tip={`For database tools and other programs on this ${computer}`} onClick={() => host.do({ action: 'bridge', on: true })}>
      <Icon name="bridge" size={14} />
      {stage === 'off' ? `Allow ${computer} apps…` : 'Waiting for cauldron-bridge'}
    </button>
  );
}

/** What its app could not reach, since it has started. */
function Refused({ container, since }: { container: ContainerSummary; since: string }) {
  const host = useHost();
  const outside = useOutside();
  const [newest, ...others] = refusals(outside).filter(({ container: id, time }) => id === container.Id && time >= Date.parse(since));
  if (!newest) return null;
  return (
    <p className={styles.refused}>
      <Icon name="warning" size={14} />
      <span>
        {newest.message}
        {others.length > 0 && ` +${others.length} more`}
      </span>
      <button type="button" className={styles.wayOut} onClick={() => host.do(newest.reason === 'blocked' ? { action: 'open', view: 'bridge', params: {} } : { action: 'bridge', on: true })}>
        {newest.reason === 'blocked' ? 'Show Access' : 'Turn On cauldron-bridge…'}
      </button>
    </p>
  );
}

/** A program knows its own port, and not the one on the PC. */
function whereTo(address: string, container: ContainerSummary, outside: ReturnType<typeof useOutside>): Action {
  const { hostname, port, protocol, pathname, search } = new URL(address);
  const inside = ['localhost', '127.0.0.1', '0.0.0.0', '[::]', '[::1]'].includes(hostname);
  const published = openPorts([container], outside).find(({ inside, protocol: kind }) => kind === 'tcp' && inside === Number(port || (protocol === 'https:' ? 443 : 80)));
  if (!inside) return { action: 'browse', address };
  if (!published) return { action: 'notify', kind: 'info', text: `Port ${port || 80} is not published. Run the container with -p ${port || 80}:${port || 80} to open it.` };
  return toShow(published, pathname + search);
}
