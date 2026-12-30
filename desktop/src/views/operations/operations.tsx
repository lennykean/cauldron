// What happens to projects right now, at the bottom of a view. It takes no room while nothing happens.

import { useEffect, useRef, useState } from 'react';
import { useOperations } from '../../model/engine.ts';
import { bytes, counted } from '../../model/format.ts';
import { activityOf, hasFailed, picture, reasonOf, titleOf, type Activity, type Operation } from '../../model/operations.ts';
import { useCell } from '../../model/use-cell.ts';
import { useNow } from '../../model/use-now.ts';
import { Button, IconButton } from '../../ui/button.tsx';
import { Spinner } from '../../ui/progress.tsx';
import { StatusMark } from '../../ui/status.tsx';
import { DownloadActions } from '../download-actions.tsx';
import styles from './operations.module.css';

/** Without those that a row of the same view tells about already. */
export function Operations({ saysRow = () => false }: { saysRow?(operation: Operation): boolean }) {
  const shown = useCell(useOperations().shown).filter((operation) => !saysRow(operation));
  return (
    <div className={styles.dock}>
      {shown.map((operation) => (hasFailed(operation) ? <Failure key={operation.project} operation={operation} /> : <Progress key={operation.project} operation={operation} />))}
    </div>
  );
}

function Progress({ operation }: { operation: Operation }) {
  const title = titleOf(operation);
  const activity = useCalm(activityOf(operation));
  const isPulling = operation.images.some(({ status }) => status === 'working');
  return (
    <section className={styles.strip} aria-label={title}>
      {isPulling && <progress className={styles.line} max={1} value={operation.pulled} aria-label="Downloads" />}
      <Spinner />
      <strong role="status">{title}</strong>
      <span className={styles.activity}>
        <ActivityWords activity={activity} />
      </span>
      {isPulling && <span className={styles.amount}>{amountOf(operation)}</span>}
      <StopButton operation={operation} />
    </section>
  );
}

function Failure({ operation }: { operation: Operation }) {
  const operations = useOperations();
  const again = operations.again(operation);
  return (
    <section className={styles.strip} data-failed role="alert">
      <StatusMark status="failed" />
      <strong>{titleOf(operation)}</strong>
      <span className={styles.reason}>{reasonOf(operation)}</span>
      <DownloadActions text={reasonOf(operation)}>
        {again && (
          <Button look="outlined" icon="restart" onClick={again}>
            Try Again
          </Button>
        )}
      </DownloadActions>
      <IconButton icon="close" label="Close" onClick={() => operations.forget(operation)} />
    </section>
  );
}

export function StopButton({ operation, look }: { operation: Operation; look?: 'outlined' }) {
  const operations = useOperations();
  return (
    <Button icon="stop" look={look} disabled={operation.stopping || !operation.id} onClick={() => void operations.interrupt(operation)}>
      Stop
    </Button>
  );
}

/** How much has arrived. The size of a layer only becomes known when its download begins. */
export function amountOf({ images }: Operation): string {
  const { received, total } = picture(images);
  if (!images.some(({ status }) => status === 'working') || total === 0) return '';
  const isComplete = images.every(({ layers }) => layers.length > 0 && layers.every(({ size, state }) => size !== undefined || state === 'there'));
  return isComplete ? `${bytes(received)} of ${bytes(total)}` : `${bytes(received)} so far`;
}

/** Nobody can read what is only there for a moment. */
const LONG_ENOUGH = 450;

/** Changes at most this often, and ends with the last one. */
export function useCalm(activity: Activity): Activity {
  const [shown, setShown] = useState(activity);
  const since = useRef(0);
  const isSame = activity.text === shown.text && activity.since === shown.since && activity.output === shown.output;
  useEffect(() => {
    if (isSame) return;
    const timer = setTimeout(() => {
      since.current = performance.now();
      setShown(activity);
    }, Math.max(0, since.current + LONG_ENOUGH - performance.now()));
    return () => clearTimeout(timer);
  });
  return shown;
}

/** With a clock that goes on by itself, so that a step that says nothing for minutes looks alive. */
export function ActivityWords({ activity: { text, since, output } }: { activity: Activity }) {
  const now = useNow();
  return (
    <>
      {text}
      {since !== undefined && <span className={styles.time}>, {counted(now - since)}</span>}
      {output && <span className={styles.output}>{output}</span>}
    </>
  );
}
