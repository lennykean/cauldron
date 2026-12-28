import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import type { ContainerDetails } from '@cauldron/api-client';
import { useEngine, useRecorder } from '../../model/engine.ts';
import { duration, memory, percent } from '../../model/format.ts';
import { fromMachine, fromTop, type ProcessRow } from '../../model/processes.ts';
import { useCell } from '../../model/use-cell.ts';
import { useNow } from '../../model/use-now.ts';
import { Empty } from '../../ui/empty.tsx';
import { heatColor, heatOf } from '../../ui/heat.ts';
import { Table, type Column } from '../../ui/table.tsx';
import styles from './processes.module.css';

export function ProcessesTab({ details }: { details: ContainerDetails }) {
  const recorder = useRecorder();
  const known = useSyncExternalStore(recorder.supported.subscribe, recorder.supported.get);
  const picture = useCell(recorder.calm);
  const top = useTop(details, !known);
  const rows = useMemo(() => (known ? picture && fromMachine(picture, details.Id) : top), [known, picture, top, details.Id]);
  const now = useNow();

  if (!details.State.Running) {
    return <Empty title="Not running" />;
  }
  if (!rows) return null;
  return <Table label="Processes" noun="process" rows={rows} columns={known ? [...basic, ...measured(now)] : basic} idOf={({ key }) => key} />;
}

const basic: Column<ProcessRow>[] = [
  {
    id: 'command',
    label: 'Command',
    width: 'minmax(240px, 1fr)',
    sort: ({ command }) => command,
    // The lines to the parents only mean something as long as the parents are above.
    cell: ({ command, rails, zombie }, ordered) => (
      <code className={styles.command} data-tip={command.length > 60 ? command : undefined}>
        {!ordered && rails.map((goesOn, i) => <i key={i} data-on={goesOn || undefined} data-to={i === rails.length - 1 || undefined} />)}
        <span>{command}</span>
        {zombie && <em>ended</em>}
      </code>
    ),
  },
  { id: 'pid', label: 'PID', width: '64px', right: true, sort: ({ pid }) => pid, cell: ({ pid }) => pid },
  { id: 'user', label: 'User', width: 'minmax(80px, auto)', sort: ({ user }) => user, cell: ({ user }) => user },
];

const measured = (now: number): Column<ProcessRow>[] => [
  {
    id: 'cpu',
    label: 'CPU',
    width: '110px',
    right: true,
    sort: ({ cpu = 0 }) => cpu,
    cell: ({ cpu = 0 }) => (
      <span className={styles.cpu}>
        <i style={{ width: `${heatOf(cpu) * 40}px`, background: heatColor(heatOf(cpu)) }} />
        {percent(cpu)}
      </span>
    ),
  },
  { id: 'memory', label: 'Memory', width: '92px', right: true, sort: (row) => row.memory ?? 0, cell: (row) => memory(row.memory ?? 0) },
  { id: 'threads', label: 'Threads', width: '78px', right: true, sort: ({ threads = 0 }) => threads, cell: ({ threads }) => threads },
  { id: 'started', label: 'Runs for', width: '86px', right: true, sort: ({ started = 0 }) => now - started, cell: ({ started = now }) => duration(now - started) },
  { id: 'ports', label: 'Listens on', width: 'minmax(90px, auto)', cell: ({ ports = [] }) => <span className={styles.ports}>{ports.join(', ')}</span> },
];

const EVERY = 2000;

/** Without the machine's data, for example on a real Docker, there is only this list. */
function useTop({ Id, State }: ContainerDetails, wanted: boolean): ProcessRow[] | undefined {
  const { docker } = useEngine();
  const [rows, setRows] = useState<ProcessRow[]>();
  useEffect(() => {
    if (!wanted || !State.Running) return;
    const stopped = new AbortController();
    const ask = async () => {
      while (!stopped.signal.aborted) {
        // It fails when the container has just ended. The view will know in a moment.
        const answer = await docker.containers.top(Id, { signal: stopped.signal }).catch(() => undefined);
        if (answer) setRows(fromTop(answer));
        await new Promise((resolve) => setTimeout(resolve, EVERY));
      }
    };
    void ask();
    return () => stopped.abort();
  }, [docker, Id, State.Running, wanted]);
  return rows;
}
