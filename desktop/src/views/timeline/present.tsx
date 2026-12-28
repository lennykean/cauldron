import { useRef, useState, type ReactNode } from 'react';
import type { Moment } from '@cauldron/api-client';
import { useEngine, useTimeline } from '../../model/engine.ts';
import { ago, bytes, plural } from '../../model/format.ts';
import type { Return, TimelineState } from '../../model/timeline.ts';
import { useCell } from '../../model/use-cell.ts';
import { Button, IconButton } from '../../ui/button.tsx';
import { Check, Select } from '../../ui/field.tsx';
import type { Opening } from './files.ts';
import { Question } from './look.tsx';
import styles from './pane.module.css';

const MB = 1_000_000;
const LIMITS = [250, 500, 1000, 2000, 5000, 10_000].map((size) => size * MB);

interface PresentProps {
  state: TimelineState;
  now: number;
  isNarrow: boolean;
  /** Where the thread has no room for it. */
  saveButton: ReactNode;
  opening: Opening | undefined;
  onChoose(file: File | undefined): void;
  onOpen(file: File): void;
  onCancel(): void;
  onHold(moment: Moment): void;
  onClose(): void;
}

/** What there is to say while nobody looks at the past: the moments with a name, and how the machine saves. */
export function Present({ state, now, isNarrow, saveButton, opening, onChoose, onOpen, onCancel, onHold, onClose }: PresentProps) {
  const { cauldron } = useEngine();
  const chooser = useRef<HTMLInputElement>(null);
  const [problem, setProblem] = useState<string>();
  const { moments, automatic, limit, size } = state;
  const last = moments.findLast(({ cause }) => cause !== 'file');
  const named = moments.filter(({ name }) => name !== null).toReversed();
  const configure = (change: { automatic?: boolean; limit?: number }) => void cauldron.state.configure(change).then(() => setProblem(undefined), (error: Error) => setProblem(error.message));

  return (
    <section className={styles.present} aria-label="Now">
      <header>
        <h1>{isNarrow ? 'Saving' : 'Now'}</h1>
        {isNarrow ? (
          <div className={styles.tools}>
            <IconButton icon="close" label="Close" onClick={onClose} />
          </div>
        ) : (
          saveButton
        )}
        {!isNarrow && (
          <p>
            {last ? `Last saved ${ago(now - last.time)}` : 'Nothing saved'}
          </p>
        )}
      </header>
      {problem && (
        <p className={styles.problem} role="alert">
          {problem}
        </p>
      )}
      {opening && <OpeningFile {...opening} onOpen={onOpen} onCancel={onCancel} />}
      {named.length > 0 && (
        <div className={styles.names}>
          <h2>Names</h2>
          <ul>
            {named.map((moment) => (
              <li key={moment.id}>
                <button type="button" onClick={() => onHold(moment)}>
                  <span>{moment.name}</span>
                  <span>{ago(now - moment.time)}</span>
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
      <div className={styles.saving}>
        {!isNarrow && <h2>Saving</h2>}
        <Check checked={automatic} onChange={(automatic) => configure({ automatic })}>
          Save automatically
        </Check>
        {automatic && <p>Every second, old unnamed moments are removed</p>}
        <div className={styles.limit}>
          <span>Limit</span>
          <Select label="Limit" value={String(limit)} options={[...new Set([...LIMITS, limit])].sort((a, b) => a - b).map((size) => ({ value: String(size), label: bytes(size) }))} onChange={(limit) => configure({ limit: Number(limit) })} />
        </div>
        <Meter size={size} limit={limit} moments={moments.length} />
        <input
          ref={chooser}
          type="file"
          hidden
          onChange={({ target }) => {
            onChoose(target.files?.[0]);
            target.value = '';
          }}
        />
        <Button look="outlined" icon="files" disabled={opening?.under !== undefined} onClick={() => chooser.current!.click()}>
          Open File…
        </Button>
      </div>
    </section>
  );
}

function OpeningFile({ file, under, onOpen, onCancel }: Opening & Pick<PresentProps, 'onOpen' | 'onCancel'>) {
  const text = under ? `${bytes(under.read)} of ${bytes(file.size)}` : `Open ${file.name}? Its programs run on this machine, so only open files that you trust.`;
  return <Question text={text} answer="Open" isBusy={under !== undefined} onAnswer={() => onOpen(file)} onCancel={onCancel} />;
}

function Meter({ size, limit, moments }: { size: number; limit: number; moments: number }) {
  return (
    <div className={styles.meter}>
      <meter min={0} max={limit} value={size} aria-label="Space for moments" />
      <span>
        {plural(moments, 'moment')}, {bytes(size)}
      </span>
    </div>
  );
}

/** Says that the machine went back, and offers to undo it. */
export function Returned({ onUndo }: { onUndo(moment: Moment): void }) {
  const timeline = useTimeline();
  const returned = useCell(timeline.returned);
  const restoring = useCell(timeline.restoring);
  if (!returned) return null;
  const { saved } = returned;
  return (
    <div className={styles.returned}>
      <p>{wordsOf(returned)}</p>
      <div>
        {saved && (
          <Button look="outlined" icon="unnamed" disabled={!!restoring} onClick={() => onUndo(saved)}>
            Undo
          </Button>
        )}
        <IconButton icon="close" label="Close" onClick={() => timeline.returned.set(undefined)} />
      </div>
    </div>
  );
}

export function wordsOf({ to, pause }: Return): string {
  const place = to.name ? `“${to.name}”` : clockOf(to.time);
  return `${to.cause === 'file' ? 'Now' : 'Back'} at ${place}, paused for ${pauseWords(pause)}`;
}

const clockOf = (time: number): string => new Date(time).toLocaleTimeString('en-GB');
/** The number and its unit stay on one line. */
const pauseWords = (ms: number): string => (ms < 100 ? `${Math.round(ms)}\u00a0ms` : `${(ms / 1000).toFixed(1)}\u00a0s`);
