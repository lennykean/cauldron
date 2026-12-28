// Everything that programs write about a container: while its image is downloaded or built, and when it runs.

import type { ContainerDetails } from '@cauldron/api-client';
import { useMemo, useState, useSyncExternalStore } from 'react';
import { useHost } from '../../host/host.ts';
import { useEngine, useLists } from '../../model/engine.ts';
import { amount, bytes } from '../../model/format.ts';
import type { Item } from '../../model/items.ts';
import { LogRows, StepLines, type LineList } from '../../model/logs.ts';
import type { ImagePull } from '../../model/operations.ts';
import { resolvePath, type LinePlace } from '../../model/places.ts';
import type { LayerState, PullLayer } from '../../model/pull.ts';
import { pullOf, type Setup, type SetupOutput } from '../../model/setup.ts';
import { useContainer } from '../../model/use-container.ts';
import { useLogs } from '../../model/use-logs.ts';
import { ROW } from '../logs/log-line.tsx';
import { LogList } from '../logs/log-list.tsx';
import styles from './row-output.module.css';

interface RowOutputProps {
  item: Item;
  setup: Setup | undefined;
  output: SetupOutput | undefined;
  /** Opens a file of the project. The path begins in its folder. */
  onFile(place: LinePlace): void;
}

export function RowOutput({ item: { plan, container }, setup, output, onFile }: RowOutputProps) {
  const kept = useMemo(() => linesOf(plan?.problem?.output), [plan?.problem?.output]);
  if (plan) {
    const pull = setup && pullOf(setup, plan);
    if (pull) return <Layers pull={pull} />;
    const lines = output?.of(plan.isEnvironment ? output.environment : plan.name);
    // The program of the container to work in only waits. What the project's own commands say is worth more.
    if (!container || plan.state === 'working' || (plan.isEnvironment && lines && lines.lines.length > 0)) return <OutputBox lines={lines && lines.lines.length > 0 ? lines : kept} onFile={onFile} />;
  }
  return container ? <OwnOutput id={container.Id} /> : <Nothing />;
}

/** After a reload, wci still knows the end of what has failed. */
function linesOf(texts: readonly string[] = []): StepLines {
  const lines = new StepLines();
  for (const text of texts) lines.line(text, Date.now(), false);
  return lines;
}

/** How many of the last lines. */
const LAST = 200;
/** In rows. More would hide the other containers. */
const HIGHEST = 12;

function OwnOutput({ id }: { id: string }) {
  const { details } = useContainer(id);
  return details ? <Logs details={details} /> : <Nothing />;
}

function Logs({ details }: { details: ContainerDetails }) {
  const host = useHost();
  const { docker } = useEngine();
  const { logs, loaded } = useLogs(docker, details, useLists().starts.get(details.Id) ?? 0, LAST);
  const openFile = ({ path, ...place }: LinePlace) => host.do({ action: 'files', container: details.Id, path: resolvePath(details.Config.WorkingDir, path), ...place });
  return <OutputBox lines={logs} isComplete={loaded} onFile={openFile} />;
}

const Nothing = () => <p className={styles.nothing}>No output</p>;

/** Above and below the lines, as in the list itself. */
const PADDING = 6;

/** The last lines, as high as there are some. */
export function OutputBox({ lines, isComplete = true, onFile }: { lines: LineList; isComplete?: boolean; onFile(place: LinePlace): void }) {
  const host = useHost();
  const version = useSyncExternalStore(lines.subscribe, () => lines.version);
  const [columns, setColumns] = useState(100);
  const rows = useMemo(() => new LogRows(lines, { columns }), [lines, columns]);
  useMemo(() => rows.update(), [rows, version]);
  if (rows.rows === 0) return isComplete ? <Nothing /> : <div className={styles.nothing} />;
  return (
    <div className={styles.output} style={{ height: Math.min(HIGHEST, rows.rows) * ROW + 2 * PADDING }}>
      <LogList rows={rows} search={undefined} times={false} names={0} onLink={(address) => host.do({ action: 'browse', address })} onFile={onFile} onContext={undefined} onColumns={setColumns} />
    </div>
  );
}

const WORDS: Record<LayerState, string> = { waiting: 'Waiting', downloading: '', downloaded: 'Downloaded', extracting: 'Unpacking', done: 'Ready', there: 'Cached' };

/** The layers of an image, as they arrive. */
function Layers({ pull: { name, layers } }: { pull: ImagePull }) {
  return (
    <ul className={styles.layers} aria-label={`Layers of ${name}`}>
      {layers.map((layer) => (
        <li key={layer.id} data-state={layer.state}>
          <code>{layer.id}</code>
          <span className={styles.bar} style={{ '--part': layer.state === 'waiting' ? 0 : layer.state === 'downloading' ? layer.progress : 1 } as React.CSSProperties} aria-hidden />
          <output>{wordsFor(layer)}</output>
        </li>
      ))}
      {layers.length === 0 && <li>Looking up layers</li>}
    </ul>
  );
}

function wordsFor({ state, size, progress }: PullLayer): string {
  if (state === 'downloading') return size ? amount(size * progress, size) : 'Downloading';
  return size && state === 'done' ? bytes(size) : WORDS[state];
}
