import { explain, messageOf, problems } from '@cauldron/shared';
import { Empty } from '../ui/empty.tsx';
import { Waiting } from '../ui/progress.tsx';
import styles from './no-engine.module.css';

/** The same words as in the side bar. An engine that has not answered for a while is usually still starting. */
export function NoEngine({ error }: { error?: unknown }) {
  const { name } = explain(error, false);
  const { title, text } = problems[name];
  return (
    <Empty title={title}>
      {name !== 'starting' && error !== undefined && <p>{messageOf(error)}</p>}
      <p>{text}</p>
    </Empty>
  );
}

/** Until the first answer. If that takes long, somebody wants to know why there is nothing. */
export function WaitingForEngine() {
  return (
    <>
      <Waiting label="Waiting for the engine" />
      <div className={styles.late}>
        <Empty title={problems.starting.title}>
          <p>{problems.starting.text}</p>
        </Empty>
      </div>
    </>
  );
}
