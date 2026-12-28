import { useCallback, useEffect, useImperativeHandle, useLayoutEffect, useReducer, useRef, useState, type Ref } from 'react';
import { count } from '../../model/format.ts';
import type { LogLine, LogRows, LogSource } from '../../model/logs.ts';
import type { LinePlace } from '../../model/places.ts';
import { Button } from '../../ui/button.tsx';
import { Line, nameWidth, ROW, TIME } from './log-line.tsx';
import styles from './logs.module.css';

interface LogListProps {
  rows: LogRows;
  search: RegExp | undefined;
  times: boolean;
  /** How long the longest name of a container is. 0 if there is only one container. */
  names: number;
  onLink(address: string, source: LogSource | undefined): void;
  onFile(place: LinePlace, source: LogSource | undefined): void;
  onContext: ((line: LogLine) => void) | undefined;
  /** Tells how many letters fit in a row. */
  onColumns(columns: number): void;
  ref?: Ref<LogListHandle>;
}

export interface LogListHandle {
  /** Moves the line into the middle, and marks it. */
  show(line: LogLine): void;
}

/** So many rows above and below the window exist too, so that scrolling is smooth. */
const SPARE = 12;
/** Left of the text, and right of it, as in the style sheet. */
const SIDES = 28;

/** Only draws the lines that are in the window. New lines keep it at the end, until somebody scrolls up. */
export function LogList({ rows, search, times, names, onLink, onFile, onContext, onColumns, ref }: LogListProps) {
  const box = useRef<HTMLDivElement>(null);
  const [size, letter] = useSize(box);
  const [top, setTop] = useState(0);
  const [follows, setFollows] = useState(true);
  const [marked, setMarked] = useState<number>();
  const { shown } = rows;
  const wrap = Number.isFinite(rows.columns);
  /** What is in front of each line, in letters. */
  const front = (times ? TIME : 0) + nameWidth(names);
  const columns = Math.max(20, Math.floor((size.width - SIDES) / letter) - front);
  useLayoutEffect(() => onColumns(columns), [columns, onColumns]);

  const most = Math.max(0, rows.rows * ROW + 2 * PADDING - size.height);
  const at = follows ? most : Math.min(top, most);
  const from = rows.at(Math.floor(at / ROW) - SPARE);
  const to = rows.at(Math.ceil((at + size.height) / ROW) + SPARE);

  // Lines that are gone at the top would move everything that somebody is reading.
  const gone = useRef({ rows, count: 0 });
  useLayoutEffect(() => {
    const element = box.current!;
    if (gone.current.rows !== rows) gone.current = { rows, count: rows.gone };
    if (follows) element.scrollTop = element.scrollHeight;
    else if (rows.gone > gone.current.count) element.scrollTop -= (rows.gone - gone.current.count) * ROW;
    gone.current.count = rows.gone;
  });

  const [unread, countUnread] = useReducer((_: number, last: number) => last, shown.at(-1)?.number ?? -1);
  const last = shown.at(-1)?.number ?? -1;
  useEffect(() => {
    if (follows) countUnread(last);
  }, [follows, last]);

  useImperativeHandle(ref, () => ({
    show(line) {
      const index = rows.find(line.number);
      setFollows(false);
      setMarked(line.number);
      const place = Math.max(0, rows.topOf(index) * ROW - box.current!.clientHeight / 2);
      setTop(place);
      requestAnimationFrame(() => (box.current!.scrollTop = place));
    },
  }));

  const onScroll = useCallback(() => {
    const { scrollTop, scrollHeight, clientHeight } = box.current!;
    setTop(scrollTop);
    setFollows(scrollHeight - scrollTop - clientHeight < 2);
  }, []);

  const news = follows ? 0 : shown.length - 1 - (unread < 0 ? -1 : rows.find(unread));
  return (
    <div className={styles.list}>
      <div ref={box} className={styles.scroll} role="log" aria-label="Logs" tabIndex={0} data-wrap={wrap || undefined} onScroll={onScroll} onWheel={({ deltaY }) => deltaY < 0 && most > 0 && setFollows(false)}>
        <div style={{ height: rows.rows * ROW, minWidth: wrap ? undefined : Math.ceil((rows.widest + front) * letter) + SIDES, '--front': `${front}ch` } as React.CSSProperties}>
          <div style={{ transform: `translateY(${rows.topOf(from) * ROW}px)` }}>
            {shown.slice(from, to + 1).map((line, i) => (
              <Line key={line.number} line={line} rows={rows.topOf(from + i + 1) - rows.topOf(from + i)} search={search} times={times} names={names} onLink={onLink} onFile={onFile} onContext={onContext} marked={marked === line.number} />
            ))}
          </div>
        </div>
      </div>
      {!follows && (
        <Button icon="tail" look="solid" className={styles.newest} onClick={() => setFollows(true)}>
          {news > 0 ? `${count(news)} new` : 'Newest'}
        </Button>
      )}
    </div>
  );
}

const PADDING = 6;

/** The size of the window, and how wide a letter is. */
function useSize(box: React.RefObject<HTMLDivElement | null>): [{ width: number; height: number }, number] {
  const [size, setSize] = useState({ width: 800, height: 0 });
  const [letter, setLetter] = useState(7.2);
  useLayoutEffect(() => {
    const element = box.current!;
    const measure = () => setSize({ width: element.clientWidth, height: element.clientHeight });
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    measure();
    const probe = element.appendChild(document.createElement('span'));
    probe.className = styles.probe!;
    probe.textContent = 'x'.repeat(200);
    setLetter(probe.getBoundingClientRect().width / 200 || 7.2);
    probe.remove();
    return () => observer.disconnect();
  }, [box]);
  return [size, letter];
}
