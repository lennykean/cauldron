import type { Environment } from '@cauldron/api-client';
import { Button, IconButton } from '../../ui/button.tsx';
import type { ProjectControl } from '../containers/project-actions.tsx';
import type { Known } from './known.ts';
import styles from './project.module.css';

/**
 * The container runs, but with an image that lacks something. Without this, somebody looks for the reason in their code.
 * Another build with the cache would give them the same image.
 */
export function ImageProblem({ environment: { container, imageProblem }, control, known }: { environment: Environment; control: ProjectControl; known: Known }) {
  if (!imageProblem) return null;
  // It is news again if the next container has the same problem.
  const news = `${container}: ${imageProblem.text}`;
  if (known.has(news)) return null;
  return (
    <section className={styles.copy}>
      <p role="status">
        <span data-tip={imageProblem.detail}>{imageProblem.text}</span>
      </p>
      <span className={styles.buttons}>
        <Button look="solid" small disabled={control.isBusy} tip="Without the cache" onClick={() => control.run('rebuild', true)}>
          Build Again
        </Button>
        <IconButton icon="close" label="Close" onClick={() => known.add(news)} />
      </span>
    </section>
  );
}
