import type { MomentDetails } from '@cauldron/api-client';
import type { Snapshot } from '@cauldron/shared';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { flushSync } from 'react-dom';
import { useEngine, useTimeline } from '../../model/engine.ts';
import { ago, bytes, plural, time } from '../../model/format.ts';
import { useCell } from '../../model/use-cell.ts';
import { Button, IconButton } from '../../ui/button.tsx';
import { classes } from '../../ui/classes.ts';
import { Waiting } from '../../ui/progress.tsx';
import { StatusMark } from '../../ui/status.tsx';
import { compare, type Comparison, type Pair, type Side } from './compare.ts';
import { whereabouts, type Knot } from './layout.ts';
import { NameField } from './name-field.tsx';
import styles from './pane.module.css';
import { saveAsFile } from './files.ts';

interface LookProps {
  knot: Knot;
  /** Otherwise the pointer is only passing by. */
  isHeld: boolean;
  /** Then somebody has to be able to close it. */
  isNarrow: boolean;
  /** Where there is little room, only the differences matter. */
  isShort: boolean;
  isCurrent: boolean;
  now: number;
  lists: Snapshot;
  onGoBack(): void;
  onClose(): void;
}

/** What somebody is about to do with a moment, until they look at another one. */
interface Asked {
  id: string;
  step?: 'name' | 'remove' | 'file';
  /** How much of the file is there, and how to stop it. */
  under?: { bytes: number; stop(): void };
  problem?: string;
}

/** What there was at a moment, next to what there is now. Looking changes nothing. */
export function Look({ knot: { moment, strand }, isHeld, isNarrow, isShort, isCurrent, now, lists, onGoBack, onClose }: LookProps) {
  const { cauldron } = useEngine();
  const timeline = useTimeline();
  const restoring = useCell(timeline.restoring);
  const { details, problem: silence } = useMomentDetails(moment.id);
  const title = useRef<HTMLHeadingElement>(null);
  const [asked, setAsked] = useState<Asked>();
  const { id, name } = moment;
  const { step, under, problem } = isHeld && asked?.id === id ? asked : ({} as Asked);
  const isFromFile = moment.cause === 'file';
  const clock = time(moment.time, now);
  const place = [name !== null && clock, ago(now - moment.time), whereabouts(strand, moment)].filter(Boolean).join(', ');

  const change = (next: Omit<Asked, 'id'> | undefined) => setAsked((asked) => (asked && asked.id !== id ? asked : next && { ...next, id }));
  const ask = (step: Asked['step']) => setAsked({ id, step });
  /** The field or the button that somebody has just used is gone, and the keyboard needs a place to be. */
  const leave = () => {
    flushSync(() => change(undefined));
    // While a file was on its way, they have perhaps gone somewhere else.
    if (document.activeElement === document.body) title.current?.focus();
  };
  const attempt = (action: Promise<unknown>, done = leave) => void action.then(done, (error: Error) => change({ problem: error.message }));
  const remove = () => attempt(cauldron.state.remove(id), onClose);
  const download = async () => {
    const stopped = new AbortController();
    const tell = (bytes: number) => change({ step: 'file', under: { bytes, stop: () => stopped.abort() } });
    tell(0);
    try {
      const { data } = await cauldron.state.download(id, { signal: stopped.signal });
      await saveAsFile(data, `${name ?? clock.replaceAll(':', '.')}.cauldron`, tell);
    } catch (error) {
      if (!stopped.signal.aborted) throw error;
    }
  };

  return (
    <section className={styles.look} aria-label="What there was" data-passing={isHeld ? undefined : ''}>
      <header>
        {step === 'name' ? (
          <h1>
            <NameField
              name={name ?? ''}
              onDone={(text, isByKey) => {
                const next = text === undefined ? name : text.trim() || null;
                attempt(next === name ? Promise.resolve() : cauldron.state.rename(id, next), isByKey ? leave : () => change(undefined));
              }}
            />
          </h1>
        ) : (
          <h1 ref={title} tabIndex={-1} data-look>
            {name ?? clock}
          </h1>
        )}
        <div className={styles.tools}>
          <IconButton icon="edit" label={name === null ? 'Name' : 'Rename'} disabled={!isHeld} onClick={() => ask('name')} />
          <IconButton icon="download" label="Download" disabled={!isHeld} onClick={() => ask('file')} />
          <IconButton icon="remove" label={isCurrent ? 'In use now' : 'Remove'} disabled={!isHeld || isCurrent} onClick={() => (name === null ? remove() : ask('remove'))} />
          {isNarrow && <IconButton icon="close" label="Close" onClick={onClose} />}
        </div>
        <p>
          {place}
          {!strand.isTrunk && strand.from && <span> · branch</span>}
        </p>
      </header>

      {problem && (
        <p className={styles.problem} role="alert">
          {problem}
        </p>
      )}
      {step === 'remove' ? (
        <Question text={`Remove “${name}”? This cannot be undone.`} answer="Remove" onAnswer={remove} onCancel={leave} />
      ) : step === 'file' ? (
        <Question
          text={under ? `${bytes(under.bytes)} so far` : 'The file contains everything in memory, also passwords and keys.'}
          answer="Download"
          isBusy={under !== undefined}
          onAnswer={() => attempt(download())}
          onCancel={under?.stop ?? leave}
        />
      ) : (
        <div className={styles.back}>
          <Button look="solid" icon="rewind" disabled={!isHeld || !!restoring} onClick={onGoBack}>
            {restoring?.id === id ? 'Going Back…' : isFromFile ? 'Go There' : 'Go Back'}
          </Button>
          <p>
            {!isHeld
              ? 'Click to stay here'
              : `${isFromFile ? 'Replaces this machine.' : 'Memory, files and databases go back.'} Terminals and connections end, the rest can be undone.`}
          </p>
        </div>
      )}

      {details ? (
        <Compared comparison={compare(details, lists)} at={isFromFile ? 'In the file' : clock} isFromFile={isFromFile} isShort={isShort} />
      ) : silence ? (
        <p className={styles.problem} role="alert">
          {silence}
        </p>
      ) : (
        <Waiting />
      )}
    </section>
  );
}

interface QuestionProps {
  text: string;
  answer: string;
  /** They have answered, and it takes a while. */
  isBusy?: boolean;
  onAnswer(): void;
  onCancel(): void;
}

export function Question({ text, answer, isBusy = false, onAnswer, onCancel }: QuestionProps) {
  return (
    <div
      className={styles.question}
      role="group"
      aria-label={answer}
      onKeyDown={(event) => {
        if (event.key !== 'Escape') return;
        event.stopPropagation();
        onCancel();
      }}
    >
      <p>{text}</p>
      <div>
        <Button look="solid" disabled={isBusy} onClick={onAnswer} autoFocus>
          {answer}
        </Button>
        {/* Then the keyboard goes on from here. */}
        <Button key={isBusy ? 'stop' : 'no'} look="outlined" onClick={onCancel} autoFocus={isBusy}>
          Cancel
        </Button>
      </div>
    </div>
  );
}

interface ComparedProps {
  comparison: Comparison;
  at: string;
  /** Then nothing in it was ever removed here. */
  isFromFile: boolean;
  isShort: boolean;
}

function Compared({ comparison: { groups, volumes, containers, different, effect }, at, isFromFile, isShort }: ComparedProps) {
  const shown = groups.map(({ project, pairs }) => ({ project, pairs: isShort ? pairs.filter(({ isDifferent }) => isDifferent) : pairs })).filter(({ pairs }) => pairs.length > 0);
  const same = containers - different;
  const gone = isFromFile ? <Nothing /> : 'Removed';
  const hasProjects = shown.some(({ project }) => project !== undefined);
  return (
    <div className={styles.compared}>
      <p className={styles.sum}>
        {different > 0 ? effect : containers === 0 ? 'No containers, as now' : `Same ${plural(containers, 'container')} as now`}
      </p>
      {(shown.length > 0 || volumes.length > 0) && (
        <table>
          <thead>
            <tr>
              <th scope="col">
                <span className={styles.hidden}>Container</span>
              </th>
              <th scope="col">{at}</th>
              <th scope="col">Now</th>
            </tr>
          </thead>
          {shown.map(({ project, pairs }) => (
            <tbody key={project ?? ''}>
              {hasProjects && (
                <tr className={styles.group}>
                  <th colSpan={3} scope="rowgroup">
                    {project ?? 'Containers'}
                  </th>
                </tr>
              )}
              {pairs.map((pair) => (
                <PairLine key={pair.name} pair={pair} gone={gone} />
              ))}
            </tbody>
          ))}
          {volumes.length > 0 && (
            <tbody>
              <tr className={styles.group}>
                <th colSpan={3} scope="rowgroup">
                  Volumes
                </th>
              </tr>
              {volumes.map(({ name, then }) => (
                <tr key={name}>
                  <th scope="row">{name}</th>
                  <td>{then ? 'There' : <Nothing />}</td>
                  <td>{then ? gone : 'There'}</td>
                </tr>
              ))}
            </tbody>
          )}
        </table>
      )}
      {isShort && same > 0 && different > 0 && <p className={styles.sum}>{plural(same, 'other')} as now</p>}
    </div>
  );
}

function PairLine({ pair: { name, then, now, isDifferent }, gone }: { pair: Pair; gone: ReactNode }) {
  return (
    <tr className={classes(!isDifferent && styles.same)}>
      <th scope="row">{name}</th>
      <td>{then ? <SideWords side={then} /> : <Nothing />}</td>
      <td>{now ? <SideWords side={now} /> : gone}</td>
    </tr>
  );
}

function SideWords({ side: { status, words } }: { side: Side }) {
  return (
    <span className={styles.side}>
      <StatusMark status={status} size={9} isSaid />
      <span>{words}</span>
    </span>
  );
}

const Nothing = () => (
  <span className={styles.nothing} aria-label="Not there">
    –
  </span>
);

/** The last ones stay until the new ones are there. Nobody needs those of a moment that the pointer only passes. */
function useMomentDetails(id: string): { details?: MomentDetails; problem?: string } {
  const timeline = useTimeline();
  const [answer, setAnswer] = useState<{ details?: MomentDetails; problem?: string }>({});
  useEffect(() => {
    let isWanted = true;
    const tell = (next: typeof answer) => isWanted && setAnswer(next);
    const ask = () => void timeline.details(id).then((details) => tell({ details }), (error: Error) => tell({ problem: error.message }));
    const timer = setTimeout(ask, 40);
    return () => {
      isWanted = false;
      clearTimeout(timer);
    };
  }, [timeline, id]);
  return answer;
}
