import type { Moment } from '@cauldron/api-client';
import { memo, useEffect, useImperativeHandle, useLayoutEffect, useRef, type KeyboardEvent, type MouseEvent, type PointerEvent, type ReactNode, type Ref } from 'react';
import { ago, plural, time } from '../../model/format.ts';
import { classes } from '../../ui/classes.ts';
import { Icon } from '../../ui/icon.tsx';
import { StatusMark } from '../../ui/status.tsx';
import type { HappeningKind } from './chronicle.ts';
import { horizonOf, knotAt, knotOf, onTheWay, ROW, TOP, whereabouts, type Knot, type Layout, type Row } from './layout.ts';
import { NameField } from './name-field.tsx';
import { BALL, BALL_BELOW, type Scene } from './paint.ts';
import { ThreadCanvas } from './thread-canvas.ts';
import styles from './thread.module.css';
import type { Measures } from './yarn.ts';

export interface ThreadHandle {
  focus(): void;
  /** Goes up along the thread. */
  showPresent(): void;
}

interface ThreadProps {
  ref?: Ref<ThreadHandle>;
  layout: Layout;
  now: number;
  measures: Measures;
  heatOf: Scene['heatOf'];
  /** Undefined is the present. */
  looked: Knot | undefined;
  isHeld: boolean;
  /** Next to the present. */
  present: ReactNode;
  /** The moment that gets its name right now. */
  naming: string | undefined;
  onPoint(knot: Knot | undefined): void;
  onHold(knot: Knot | undefined): void;
  /** Leads the keyboard to what there was at this moment. */
  onEnter(): void;
  /** Shows more of what is wound up. */
  onMore(): void;
  onNamed(moment: Moment, name: string | undefined, isByKey: boolean): void;
}

/** The thread with everything that hangs on it. The present is at the top. */
export function Thread({ ref, layout, now, measures, heatOf, looked, isHeld, present, naming, onPoint, onHold, onEnter, onMore, onNamed }: ThreadProps) {
  const scroller = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const slider = useRef<HTMLDivElement>(null);
  const canvas = useRef<ThreadCanvas>(undefined);
  /** When each row came. 0 for those that were there from the beginning. */
  const born = useRef(new Map<string, number>());
  useImperativeHandle(
    ref,
    () => ({
      focus: () => slider.current!.focus({ preventScroll: true }),
      showPresent: () => scroller.current!.scrollTo({ top: 0, behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth' }),
    }),
    [],
  );

  useLayoutEffect(() => {
    canvas.current = new ThreadCanvas(content.current!, scroller.current!);
    return () => canvas.current!.close();
  }, []);
  const horizon = looked ? horizonOf(layout, looked) : 0;
  useLayoutEffect(() => canvas.current!.show({ layout, measures, heatOf, looked, horizon }));
  useEffect(() => {
    const [now, before] = [performance.now(), born.current];
    born.current = new Map(layout.rows.map(({ key }) => [key, before.get(key) ?? (before.size > 0 ? now : 0)]));
  }, [layout]);
  const isNew = ({ key }: Row) => born.current.size > 0 && performance.now() - (born.current.get(key) ?? Infinity) < 500;

  // Whatever people have chosen has to be in sight, also when the rest of the view takes some of the
  // room. If they scroll away from it then, that is up to them.
  const chosen = isHeld ? looked?.moment.id : undefined;
  const place = useRef(0);
  useLayoutEffect(() => void (place.current = looked?.y ?? 0));
  useEffect(() => {
    if (chosen === undefined) return;
    const box = scroller.current!;
    const reveal = () => {
      const y = place.current;
      const [top, bottom] = [box.scrollTop + ROW, box.scrollTop + box.clientHeight - 2 * ROW];
      if (y < top) box.scrollTop = y - 2 * ROW;
      else if (y > bottom) box.scrollTop = y - box.clientHeight + 3 * ROW;
    };
    const observer = new ResizeObserver(reveal);
    observer.observe(box);
    return () => observer.disconnect();
  }, [chosen]);

  const textAt = measures.text;
  const find = ({ clientX, clientY }: MouseEvent): Knot | undefined => {
    const box = content.current!.getBoundingClientRect();
    const [x, y] = [clientX - box.left, clientY - box.top];
    if (y < TOP + ROW / 2 - 2) return undefined;
    const row = x >= textAt ? layout.rows.find((row) => Math.abs(row.y - y) <= ROW / 2 && row.moment) : undefined;
    return row ? knotOf(layout, row.moment!.id) : knotAt(layout, y, (x - measures.x) / measures.lane);
  };
  const isPressed = useRef(false);
  const isElsewhere = ({ target }: MouseEvent) => (target as Element).closest('button, input') !== null;
  const pointer = {
    // A finger that comes down may only want to scroll, so it has to go up again first.
    onClick: (event: MouseEvent) => {
      if (!isElsewhere(event)) onHold(find(event));
    },
    onPointerDown: (event: PointerEvent) => {
      if (event.button !== 0 || event.pointerType !== 'mouse' || isElsewhere(event)) return;
      isPressed.current = true;
      event.currentTarget.setPointerCapture(event.pointerId);
      slider.current!.focus({ preventScroll: true });
      onHold(find(event));
    },
    onPointerMove: (event: PointerEvent) => {
      if (event.pointerType !== 'mouse') return;
      if (isPressed.current) onHold(find(event));
      else onPoint(isElsewhere(event) ? undefined : find(event));
    },
    onPointerUp: () => (isPressed.current = false),
    onPointerCancel: () => (isPressed.current = false),
    onPointerLeave: () => onPoint(undefined),
  };

  const onKeyDown = (event: KeyboardEvent) => {
    // Those are for the editor.
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    const next = afterKey(event.key, layout, looked);
    if (event.key === 'Enter' && looked) onEnter();
    else if (next === 'nothing') return;
    else if (next === 'more') onMore();
    else onHold(next);
    event.preventDefault();
  };

  const isOnTheWay = onTheWay(layout, looked);
  const { rows, older, bottom, knots } = layout;
  const height = bottom + (older ? BALL_BELOW + BALL + 20 : 36);
  return (
    <div ref={scroller} className={styles.scroller}>
      <div ref={content} className={styles.content} style={{ height }} {...pointer}>
        <div
          ref={slider}
          className={styles.slider}
          role="slider"
          tabIndex={0}
          aria-label="Time"
          aria-orientation="vertical"
          aria-valuemin={0}
          aria-valuemax={knots.length}
          aria-valuenow={looked ? knots.length - 1 - Math.max(0, knots.findIndex(({ moment }) => moment.id === looked.moment.id)) : knots.length}
          aria-valuetext={looked ? spoken(looked, now) : 'Now'}
          onKeyDown={onKeyDown}
          style={{ width: textAt }}
        />
        {looked && (
          <div className={styles.horizon} style={{ top: horizon, left: textAt }} aria-hidden>
            <time>{time(looked.moment.time, now)}</time>
          </div>
        )}
        <ol style={{ left: textAt }}>
          <li className={classes(styles.row, styles.now, looked && styles.off)} style={{ top: TOP - ROW / 2 }}>
            <strong>Now</strong>
            <span className={styles.detail}>{present}</span>
          </li>
          {rows.map((row, i) => (
            <RowLine
              key={row.key}
              row={row}
              isOff={(row.kind !== 'mark' && row.kind !== 'day' && !isOnTheWay(row.strand, row.time)) || undefined}
              isNew={isNew(row)}
              isBesideLine={looked !== undefined && Math.abs(horizon - row.y) < 20}
              // Unless the row above has said it already.
              hasTime={i === 0 || minute(row) !== minute(rows[i - 1]!)}
              isNaming={row.kind === 'name' && row.moment!.id === naming}
              onNamed={onNamed}
            />
          ))}
        </ol>
        {older ? (
          <button type="button" className={styles.older} style={{ top: bottom + BALL_BELOW - 20, paddingLeft: Math.max(textAt, measures.x + BALL + 12) }} onClick={onMore}>
            <span>Back to {time(older.since, now).replace(/:\d\d$/, '')}</span>
            <span>{plural(older.moments, 'more moment')}</span>
          </button>
        ) : (
          knots.length > 0 && (
            <div className={styles.first} style={{ top: bottom - 2, left: textAt }}>
              Start
            </div>
          )
        )}
      </div>
    </div>
  );
}

const minute = ({ time }: Row): number => Math.floor(time / 60_000);

/** Up and down go from moment to moment, and with Page Up and Page Down from row to row. */
function afterKey(key: string, layout: Layout, looked: Knot | undefined): Knot | undefined | 'nothing' | 'more' {
  const { knots, rows, older } = layout;
  // -1 is the present.
  const at = looked ? knots.findIndex(({ moment }) => moment.id === looked.moment.id) : -1;
  const stops = [...new Set(rows.flatMap(({ kind, moment }) => (moment && kind !== 'mark' && kind !== 'day' ? [moment] : [])))].sort((a, b) => b.time - a.time);
  const now = looked?.moment.time ?? Infinity;
  switch (key) {
    case 'ArrowDown':
    case 'ArrowLeft':
      if (at === knots.length - 1 && older) return 'more';
      return knots[Math.min(at + 1, knots.length - 1)];
    case 'ArrowUp':
    case 'ArrowRight':
      return at > 0 ? knots[at - 1] : undefined;
    case 'PageDown':
      return knotOf(layout, stops.find(({ time }) => time < now)?.id) ?? (older ? 'more' : knots.at(-1));
    case 'PageUp':
      return knotOf(layout, stops.findLast(({ time }) => time > now)?.id);
    case 'Home':
      return knots.at(-1);
    case 'End':
    case 'Escape':
      return looked ? undefined : 'nothing';
    default:
      return 'nothing';
  }
}

function spoken({ moment, strand }: Knot, now: number): string {
  const parts = [moment.name, time(moment.time, now), ago(now - moment.time), whereabouts(strand, moment), !strand.isTrunk && 'on a branch'];
  return parts.filter(Boolean).join(', ');
}

interface RowLineProps {
  row: Row;
  /** Not on the way to what people look at. */
  isOff: boolean | undefined;
  isNew: boolean;
  /** The time of the moment that people look at is in the place of its own. */
  isBesideLine: boolean;
  hasTime: boolean;
  isNaming: boolean;
  onNamed: ThreadProps['onNamed'];
}

const RowLine = memo(
  function RowLine({ row, isOff, isNew, isBesideLine, hasTime, isNaming, onNamed }: RowLineProps) {
    const { kind, y, words, detail, happening, moment } = row;
    const clock = kind === 'day' || row.key.startsWith('ago ') || !hasTime ? '' : time(row.time).slice(-8, -3);
    return (
      <li className={classes(styles.row, styles[kind], isOff && styles.off, isNew && styles.new)} style={{ top: y - ROW / 2 }}>
        {happening && <HappeningMark kind={happening.kind} />}
        {isNaming ? <NameField name={words} onDone={(name, isByKey) => onNamed(moment!, name, isByKey)} /> : kind !== 'mark' && <span className={styles.words}>{words}</span>}
        {!isNaming && <span className={styles.detail}>{detail}</span>}
        <time className={classes(isBesideLine && styles.covered)}>{!isBesideLine && (kind === 'mark' && words ? words : clock)}</time>
      </li>
    );
  },
  (before, after) =>
    (['isOff', 'isNew', 'isBesideLine', 'hasTime', 'isNaming'] as const).every((name) => before[name] === after[name]) && (['key', 'y', 'words', 'detail', 'moment'] as const).every((name) => before.row[name] === after.row[name]),
);

/** The same shapes as everywhere: a disc runs, a ring does not, and a cross has failed. */
function HappeningMark({ kind }: { kind: HappeningKind }) {
  switch (kind) {
    case 'start':
      return <StatusMark status="running" isSaid />;
    case 'end':
    case 'other':
      return <StatusMark status="exited" isSaid />;
    case 'failure':
      return <StatusMark status="failed" isSaid />;
    default:
      return <Icon name={({ run: 'terminal', pull: 'pull', removal: 'minus' } as const)[kind]} size={14} />;
  }
}
