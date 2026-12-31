import type { ProjectFiles } from '@cauldron/api-client';
import { useLists, useOperations } from '../../model/engine.ts';
import { bytes } from '../../model/format.ts';
import { takenPort, whyTaken } from '../../model/making.ts';
import { activityOf, changedNothing, hasFailed, picture, reasonOf, titleOf, type Build, type ImagePull, type Operation, type Step } from '../../model/operations.ts';
import { Button } from '../../ui/button.tsx';
import { Icon } from '../../ui/icon.tsx';
import { Spinner } from '../../ui/progress.tsx';
import { StatusMark } from '../../ui/status.tsx';
import { StopOther } from '../containers/stop-other.tsx';
import { ActivityWords, amountOf, StopButton, useCalm } from './operations.tsx';
import { DownloadActions } from '../download-actions.tsx';
import styles from './start-page.module.css';

/** Takes the place of an app while its project starts, and says how far that is. `files` is for somebody who tries again. */
export function StartPage({ operation, files }: { operation: Operation; files?: ProjectFiles }) {
  const again = useOperations().again(operation, files);
  const { containers } = useLists();
  const failed = hasFailed(operation);
  const taken = failed ? takenPort(reasonOf(operation), containers) : undefined;
  return (
    <div className={styles.page}>
      <header>
        <h1 aria-live="polite">{titleOf(operation)}</h1>
        {!failed && <StopButton operation={operation} look="outlined" />}
        {taken?.by && again && <StopOther name={taken.by} port={taken.port} onStopped={again} />}
        {failed && (
          <DownloadActions text={reasonOf(operation)}>
            {again && (
              <Button look={taken?.by ? 'outlined' : 'solid'} icon="restart" onClick={again}>
                Try Again
              </Button>
            )}
          </DownloadActions>
        )}
        {failed ? <p role="alert">{`${taken ? whyTaken(taken) : reasonOf(operation)}${changedNothing(operation) ? ' Nothing was changed.' : ''}`}</p> : <Activity operation={operation} />}
      </header>
      <ul className={styles.steps} aria-label="Steps">
        {operation.images.map((image) => (
          <ImageStep key={image.id} image={image} />
        ))}
        {operation.steps.map((step) => (
          <li key={step.id}>
            <StepMark status={step.status} />
            <span>
              <small>{step.kind}</small> {step.name}
            </span>
            <output>{step.text}</output>
            {step.status === 'working' && <BuildWords build={operation.builds.find(({ service }) => step.kind === 'image' && service === step.service)} />}
          </li>
        ))}
      </ul>
    </div>
  );
}

function Activity({ operation }: { operation: Operation }) {
  const activity = useCalm(activityOf(operation));
  const amount = amountOf(operation);
  return <p>{(activity.text || 'Getting ready') + (amount && `, ${amount}`)}</p>;
}

/** Below an image that is being built: the step, and the last line that it has printed. */
function BuildWords({ build }: { build: Build | undefined }) {
  if (!build) return null;
  return (
    <p className={styles.build}>
      <ActivityWords activity={{ text: build.step, since: build.started, output: build.output }} />
    </p>
  );
}

/** The line below it fills while the image arrives. */
function ImageStep({ image }: { image: ImagePull }) {
  const { name, status, text } = image;
  const { received, total, progress } = picture([image]);
  const isArriving = status === 'working' && total > 0;
  return (
    <li>
      <StepMark status={status} />
      <span>
        <small>image</small> {name}
      </span>
      <output>{isArriving ? (received < total ? `${bytes(received)} of ${bytes(total)}` : 'Unpacking') : text}</output>
      {isArriving && <progress max={1} value={progress} aria-label={`Download of ${name}`} />}
    </li>
  );
}

function StepMark({ status }: { status: Step['status'] }) {
  if (status === 'working') return <Spinner />;
  return status === 'error' ? <StatusMark status="failed" /> : <Icon name={status === 'done' ? 'check' : 'warning'} />;
}
