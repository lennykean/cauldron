import { useCallback, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type { Cell } from '../../model/cell.ts';
import { count, plural } from '../../model/format.ts';
import { LogRows, pattern, type LineList, type LogLine, type LogSource, type StreamChoice } from '../../model/logs.ts';
import type { LinePlace } from '../../model/places.ts';
import { useCell } from '../../model/use-cell.ts';
import { Button, IconButton } from '../../ui/button.tsx';
import { CopyButton } from '../../ui/copy.tsx';
import { Empty } from '../../ui/empty.tsx';
import { Field, Select } from '../../ui/field.tsx';
import { colorOf } from './log-line.tsx';
import { LogList, type LogListHandle } from './log-list.tsx';
import styles from './logs.module.css';

/** How the user likes to see logs. The view remembers it. */
export interface LogLook {
  times: boolean;
  wrap: boolean;
}

/** For each container. More take a while, and most people only want to see the end. */
export const FIRST = 5000;

interface LogPanelProps {
  logs: LineList;
  /** Whether everything is here that was written before. */
  loaded: boolean;
  look: Cell<LogLook>;
  /** The containers, if it can have lines of several ones. */
  sources?: LogSource[];
  /** Reads everything again from the beginning. Only if it has not done that yet. */
  onAll?: (() => void) | undefined;
  /** `source` is only there if there are several. */
  onLink(address: string, source: LogSource | undefined): void;
  onFile(place: LinePlace, source: LogSource | undefined): void;
}

export function LogPanel({ logs, loaded, look, sources = [], onAll, onLink, onFile }: LogPanelProps) {
  const version = useSyncExternalStore(logs.subscribe, () => logs.version);
  const { times, wrap } = useCell(look);
  const [text, setText] = useState('');
  const [regex, setRegex] = useState(false);
  const [matchCase, setMatchCase] = useState(false);
  const [stream, setStream] = useState<StreamChoice>('all');
  const [only, setOnly] = useState<ReadonlySet<string>>(new Set());
  /** The lines until this one are cleared. */
  const [after, setAfter] = useState(-1);
  const [columns, setColumns] = useState(100);
  const [search, problem] = useMemo(() => {
    try {
      return [pattern({ text, regex, matchCase }), undefined];
    } catch (error) {
      return [undefined, (error as Error).message];
    }
  }, [text, regex, matchCase]);
  const rows = useMemo(() => new LogRows(logs, { filter: search, stream, only, columns: wrap ? columns : Infinity, after }), [logs, search, stream, only, wrap, columns, after]);
  useMemo(() => rows.update(), [rows, version]);

  const total = useMemo(() => logs.lines.length + logs.unfinished.length, [logs, version]);

  const list = useRef<LogListHandle>(null);
  const field = useRef<HTMLInputElement>(null);
  const filters = !!search || stream !== 'all' || only.size > 0;
  const toContext = useCallback((line: LogLine) => {
    setText('');
    setStream('all');
    setOnly(new Set());
    setTimeout(() => list.current?.show(line));
  }, []);

  return (
    <div
      className={styles.tab}
      onKeyDown={(event) => {
        if (event.key !== 'f' || !(event.metaKey || event.ctrlKey)) return;
        event.preventDefault();
        field.current?.select();
      }}
    >
      <div className={styles.bar}>
        <Field
          ref={field}
          icon="filter"
          placeholder="Filter"
          aria-label="Filter"
          value={text}
          onChange={setText}
          problem={problem}
          onKeyDown={(event) => event.key === 'Escape' && setText('')}
          hint={
            <>
              <IconButton small icon="case" label="Match Case" aria-pressed={matchCase} onClick={() => setMatchCase(!matchCase)} />
              <IconButton small icon="regex" label="Use Regular Expression" aria-pressed={regex} onClick={() => setRegex(!regex)} />
            </>
          }
        />
        {sources.length > 1 ? (
          <Sources sources={sources} only={only} onChange={setOnly} />
        ) : (
          <Select
            label="Output"
            value={stream}
            onChange={setStream}
            options={[
              { value: 'all', label: 'All output' },
              { value: 'stdout', label: 'stdout' },
              { value: 'stderr', label: 'stderr' },
            ]}
          />
        )}
        <span className={styles.count}>
          {filters ? `${count(rows.shown.length)} of ${plural(total, 'line')}` : plural(total, 'line')}
          {onAll && logs.lines.length >= FIRST && <Button onClick={onAll}>Load All</Button>}
        </span>
        <IconButton icon="clock" label="Timestamps" aria-pressed={times} onClick={() => look.update((now) => ({ ...now, times: !now.times }))} />
        <IconButton icon="wrap" label="Wrap Lines" aria-pressed={wrap} onClick={() => look.update((now) => ({ ...now, wrap: !now.wrap }))} />
        <CopyButton label="Copy All" text={() => rows.shown.map(({ source, text }) => (source ? `${source.name} | ${text}` : text)).join('\n')} />
        <IconButton icon="clear" label="Clear" onClick={() => setAfter(logs.lines.at(-1)?.number ?? -1)} />
      </div>
      {loaded && total === 0 ? (
        <Empty title="No output" />
      ) : (
        <LogList
          ref={list}
          rows={rows}
          search={search}
          times={times}
          names={sources.length > 0 ? Math.max(...sources.map(({ name }) => name.length)) : 0}
          onLink={onLink}
          onFile={onFile}
          onContext={filters ? toContext : undefined}
          onColumns={setColumns}
        />
      )}
    </div>
  );
}

/** A click shows only the lines of this container, and another one shows all again. With a key held, it adds one. */
function Sources({ sources, only, onChange }: { sources: LogSource[]; only: ReadonlySet<string>; onChange(only: ReadonlySet<string>): void }) {
  const choose = (id: string, adds: boolean) => {
    if (!adds) return onChange(only.size === 1 && only.has(id) ? new Set() : new Set([id]));
    const next = new Set(only);
    if (!next.delete(id)) next.add(id);
    onChange(next);
  };
  return (
    <div role="group" aria-label="Containers" className={styles.sources}>
      {sources.map((source) => (
        <button
          key={source.id}
          type="button"
          aria-pressed={only.has(source.id)}
          data-hidden={(only.size > 0 && !only.has(source.id)) || undefined}
          style={{ '--source': colorOf(source) } as React.CSSProperties}
          onClick={({ metaKey, ctrlKey, shiftKey }) => choose(source.id, metaKey || ctrlKey || shiftKey)}
        >
          {source.name}
        </button>
      ))}
    </div>
  );
}
