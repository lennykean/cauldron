import { useMemo, useState } from 'react';
import type { ContainerDetails } from '@cauldron/api-client';
import { Cell } from '../../model/cell.ts';
import { bytes, memory, percent } from '../../model/format.ts';
import type { Statistics } from '../../model/statistics.ts';
import { useCell } from '../../model/use-cell.ts';
import { Chart, type ChartLine } from '../../ui/chart.tsx';
import { Empty } from '../../ui/empty.tsx';
import { Select } from '../../ui/field.tsx';
import styles from './statistics.module.css';

const SPANS = [
  { value: '60000', label: 'Last minute' },
  { value: '600000', label: 'Last 10 minutes' },
  { value: '3600000', label: 'Last hour' },
];

const perSecond = (value: number) => `${bytes(value)}/s`;

export function StatisticsTab({ details, statistics }: { details: ContainerDetails; statistics: Statistics }) {
  const latest = useCell(statistics.latest);
  const [span, setSpan] = useState('60000');
  const pointed = useMemo(() => new Cell<number | undefined>(undefined), []);
  const lines = useMemo(() => {
    const line = (name: string, measure: keyof Statistics['series'], color: string): ChartLine => ({ name, series: statistics.series[measure], color });
    return {
      cpu: [line('CPU', 'cpu', '--heat-2')] as [ChartLine],
      memory: [line('Memory', 'memory', '--strong')] as [ChartLine],
      network: [line('Received', 'received', '--reply'), line('Sent', 'sent', '--strong')] as [ChartLine, ChartLine],
      disk: [line('Read', 'read', '--reply'), line('Written', 'written', '--strong')] as [ChartLine, ChartLine],
    };
  }, [statistics]);
  const [last, setLast] = useState(latest);
  if (latest && latest !== last) setLast(latest);

  if (!last) {
    return details.State.Running ? null : (
      <Empty title="Not running" />
    );
  }
  const shared = { span: Number(span), now: last.time, pointed };
  const { Memory: limit = 0 } = details.HostConfig;
  return (
    <div className={styles.tab}>
      <Select label="Time" value={span} options={SPANS} onChange={setSpan} />
      <div className={styles.charts}>
        <Chart title="CPU" lines={lines.cpu} kind="flames" format={percent} scale="decimal" least={0.05} note={details.HostConfig.NanoCpus ? `of ${percent(details.HostConfig.NanoCpus / 1e9)}` : undefined} {...shared} />
        <Chart title="Memory" lines={lines.memory} format={memory} scale="binary" least={2 ** 20} note={limit ? `of ${memory(limit)}` : undefined} {...shared} />
        <Chart title="Network" lines={lines.network} format={perSecond} scale="decimal" least={1000} {...shared} />
        <Chart title="Disk" lines={lines.disk} format={perSecond} scale="decimal" least={1000} {...shared} />
      </div>
    </div>
  );
}
