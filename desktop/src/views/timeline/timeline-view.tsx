import { ApiError, type Moment } from '@cauldron/api-client';
import { useCallback, useEffect, useMemo, useRef, useState, type DragEvent } from 'react';
import { useHost } from '../../host/host.ts';
import { useEngine, useLists, useMachine, useRecorder, useTimeline } from '../../model/engine.ts';
import { isRunning, statusOf } from '../../model/status.ts';
import { useCell } from '../../model/use-cell.ts';
import { useNow } from '../../model/use-now.ts';
import { Button, IconButton } from '../../ui/button.tsx';
import { classes } from '../../ui/classes.ts';
import { Empty } from '../../ui/empty.tsx';
import { heatOf } from '../../ui/heat.ts';
import { Waiting } from '../../ui/progress.tsx';
import { useMedia } from '../../ui/use-media.ts';
import { busyOf } from './busy.ts';
import { counted, type Opening } from './files.ts';
import { findAgain, layout as layOut, whereabouts, type Knot } from './layout.ts';
import { Look, Question } from './look.tsx';
import { BALL } from './paint.ts';
import { Present, Returned, wordsOf } from './present.tsx';
import { Thread, type ThreadHandle } from './thread.tsx';
import styles from './timeline.module.css';

const MOST = 60;
/** Next to the terminal, a view is wide but has only a few lines. */
const LOW = '(max-height: 379px) and (min-width: 480px)';
const NARROW = '(max-width: 639px)';

/** Otherwise VS Code opens a file that somebody drops here. Outside of webviews, it still does that unless they hold Shift. */
const keep = (event: DragEvent) => {
  event.preventDefault();
  event.stopPropagation();
};

/** The moments that the machine has saved, and the way back to them. */
export function TimelineView() {
  const host = useHost();
  const { cauldron } = useEngine();
  const timeline = useTimeline();
  const returned = useCell(timeline.returned);
  const recorder = useRecorder();
  const lists = useLists();
  // A real Docker has no such data either.
  const isCauldron = useCell(recorder.supported);
  const state = useCell(timeline.state);
  const since = useCell(timeline.since);
  const cpus = useMachine((picture) => picture?.machine.cpus) ?? 1;
  const now = useNow();
  const root = useRef<HTMLDivElement>(null);
  const thread = useRef<ThreadHandle>(null);
  const isLow = useMedia(LOW);
  const isNarrow = useMedia(NARROW) && !isLow;

  const [most, setMost] = useState(MOST);
  const [pointed, setPointed] = useState<Knot>();
  const [held, setHeld] = useState<Parameters<typeof findAgain>[1]>();
  const [naming, setNaming] = useState<string>();
  const [isSettingUp, setSettingUp] = useState(false);
  const [opening, setOpening] = useState<Opening>();
  const [problem, setProblem] = useState<{ text: string; moment?: Moment }>();
  useEffect(() => host.title('Rewind'), [host]);

  const { moments, current, known, supported } = state;
  // The clock here ticks once in a while, and a new moment is already a little further.
  const present = Math.max(now, (moments.at(-1)?.time ?? 0) + 1);
  const layout = useMemo(() => layOut({ moments, current, since, now: present, most }), [moments, current, since, present, most]);
  const busy = useMemo(() => busyOf(moments, recorder.cpu), [moments, recorder]);
  const heat = useCallback((from: number, to: number) => {
    const inUse = busy(from, to);
    return inUse === undefined ? undefined : heatOf(inUse / cpus);
  }, [busy, cpus]);
  // Whoever goes back, here or somewhere else, wants to see how it goes on from there.
  const last = useRef<Moment>(undefined);
  useEffect(() => {
    const before = last.current;
    last.current = moments.find(({ id }) => id === current);
    if (before && last.current && last.current.id !== before.id && (last.current.time < before.time || last.current.cause === 'file')) thread.current?.showPresent();
  }, [current, moments]);

  const chosen = held && findAgain(layout, held);
  const looked = (pointed && findAgain(layout, pointed)) ?? chosen;
  const isHeld = looked !== undefined && looked.moment === chosen?.moment;
  const lanes = Math.max(...layout.strands.map(({ lane }) => lane));
  const measures = useMemo(() => {
    const [x, lane, fire] = isNarrow ? [28, 11, 16] : [48, 14, 28];
    const text = x + lanes * lane + (isNarrow ? 12 : 16);
    return { x, lane, fire, text, width: Math.max(text, x + BALL + 2) };
  }, [isNarrow, lanes]);

  const hold = (knot: typeof held) => {
    setHeld(knot);
    setPointed(undefined);
    // Perhaps it was a question about another moment.
    setProblem(undefined);
    if (!knot) return;
    setSettingUp(false);
    // Whoever looks around again knows where the machine is.
    timeline.returned.set(undefined);
  };

  const goBack = async (moment: Moment, options?: { save: boolean }) => {
    setProblem(undefined);
    try {
      await timeline.restore(moment, options);
      hold(undefined);
      thread.current?.focus();
    } catch (error) {
      // Without room for the present, going back is still possible. It only cannot be undone.
      const isFull = error instanceof ApiError && error.status === 507 && options?.save !== false;
      setProblem({ text: (error as Error).message, moment: isFull ? moment : undefined });
    }
  };
  const save = async () => {
    setProblem(undefined);
    const trunk = layout.strands.find(({ isTrunk }) => isTrunk)!;
    const last = whereabouts(trunk, { time: Infinity });
    try {
      const { id } = await cauldron.state.save({ name: last ? last[0]!.toUpperCase() + last.slice(1) : 'Saved' });
      hold(undefined);
      timeline.returned.set(undefined);
      setNaming(id);
    } catch (error) {
      setProblem({ text: (error as Error).message });
    }
  };
  /** While one file is on its way, there is no room for another. */
  const choose = (file: File | undefined) => {
    if (file && !opening?.under) setOpening({ file });
  };
  const open = async (file: File) => {
    const stopped = new AbortController();
    const tell = (read: number) => setOpening({ file, under: { read, stop: () => stopped.abort() } });
    setProblem(undefined);
    tell(0);
    try {
      hold({ moment: await cauldron.state.open(counted(file.stream(), tell), { signal: stopped.signal }) });
    } catch (error) {
      if (!stopped.signal.aborted) setProblem({ text: (error as Error).message });
    }
    setOpening(undefined);
  };
  const cancel = () => (opening?.under ? opening.under.stop() : setOpening(undefined));
  const name = (moment: Moment, text: string | undefined, isByKey: boolean) => {
    setNaming(undefined);
    if (isByKey) thread.current?.focus();
    if (text !== undefined && text.trim() !== moment.name) void cauldron.state.rename(moment.id, text.trim() || null).catch((error: Error) => setProblem({ text: error.message }));
  };

  if (known && !supported)
    return (
      <Empty title="Rewind">
        <p>{isCauldron ? 'Not available' : 'Not available with a real Docker'}</p>
      </Empty>
    );

  const running = lists.containers.filter((container) => isRunning(statusOf(container))).length;
  // In a narrow place, the pane would come right under the pointer. There, it waits for a click.
  const isPreparing = isNarrow && (isSettingUp || opening !== undefined);
  const hasPane = !isNarrow || chosen !== undefined || isPreparing || returned !== undefined;
  const saveButton = (
    <Button look="outlined" icon="save" disabled={!known} onClick={() => void save()}>
      Save Moment
    </Button>
  );
  const trouble = problem && (
    <div className={styles.trouble}>
      {problem.moment ? (
        <Question text={`${problem.text}. Without saving, going back cannot be undone.`} answer="Go Back Anyway" onAnswer={() => void goBack(problem.moment!, { save: false })} onCancel={() => setProblem(undefined)} />
      ) : (
        <p role="alert">{problem.text}</p>
      )}
    </div>
  );
  return (
    <div
      ref={root}
      className={classes(styles.view, isLow ? styles.low : isNarrow ? styles.narrow : styles.wide)}
      data-low={isLow || undefined}
      onDragEnter={keep}
      onDragOver={keep}
      onDrop={(event) => {
        keep(event);
        hold(undefined);
        choose(event.dataTransfer.files[0]);
      }}
    >
      {!known && <Waiting />}
      {/* Screen readers only notice what changes in a place that was there before. */}
      <p role="status" className={styles.said}>
        {returned && wordsOf(returned)}
      </p>
      <div className={styles.past}>
        <header className={styles.header}>
          <h1>Rewind</h1>
          {!isLow && saveButton}
          {isNarrow && <IconButton icon="settings" label="Saving" aria-pressed={isSettingUp} onClick={() => (hold(undefined), setSettingUp(!isSettingUp))} />}
        </header>
        {!hasPane && trouble}
        <Thread
          ref={thread}
          layout={layout}
          now={now}
          measures={measures}
          heatOf={heat}
          looked={looked}
          isHeld={isHeld}
          present={!lists.known.has('container') ? '' : running === 0 ? 'Nothing running' : `${running} running`}
          naming={naming}
          onPoint={setPointed}
          onHold={hold}
          onEnter={() => root.current?.querySelector<HTMLElement>('[data-look]')?.focus()}
          onMore={() => setMost(most + 100)}
          onNamed={name}
        />
      </div>
      {hasPane && (
        <aside className={styles.pane} onKeyDown={({ key }) => key === 'Escape' && thread.current?.focus()}>
          {trouble}
          {!looked && <Returned onUndo={(moment) => void goBack(moment)} />}
          {looked && !isPreparing ? (
            <Look
              knot={looked}
              isHeld={isHeld}
              isNarrow={isNarrow}
              isShort={isNarrow || isLow}
              isCurrent={looked.moment.id === current}
              now={now}
              lists={lists}
              onGoBack={() => void goBack(looked.moment)}
              onClose={() => {
                hold(undefined);
                thread.current?.focus();
              }}
            />
          ) : (
            (!isNarrow || isPreparing) && (
              <Present
                state={state}
                now={now}
                isNarrow={isNarrow}
                saveButton={isLow && saveButton}
                opening={opening}
                onChoose={choose}
                onOpen={(file) => void open(file)}
                onCancel={cancel}
                onHold={(moment) => hold({ moment })}
                onClose={() => {
                  setSettingUp(false);
                  cancel();
                }}
              />
            )
          )}
        </aside>
      )}
    </div>
  );
}
