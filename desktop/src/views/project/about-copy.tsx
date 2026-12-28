import type { Environment } from '@cauldron/api-client';
import { computer } from '../../model/computer.ts';
import { hasUnreadable } from '../../model/folder/left.ts';
import { hasFolder } from '../../model/project-page.ts';
import { IconButton } from '../../ui/button.tsx';
import type { Known } from './known.ts';
import styles from './project.module.css';

const NEWS = 'the copy';

/** People look for their changes in the folder on their computer, and do not find them there. */
export function AboutCopy({ environment: { source, runsOnly }, known }: { environment: Environment; known: Known }) {
  if (!source || !('folder' in source)) return null;
  const { left = [] } = source;
  const isNews = !runsOnly && !known.has(NEWS) && hasFolder({ source });
  // Whoever goes on without a file can still find out later why it is not here.
  if (!isNews && !hasUnreadable(left)) return null;
  return (
    <section className={styles.copy}>
      {isNews && (
        <>
          <p>Changes here only reach the folder on this {computer} through Git.</p>
          <IconButton icon="close" label="Close" onClick={() => known.add(NEWS)} />
        </>
      )}
      {left.length > 0 && (
        <details>
          <summary>Not copied from this {computer}</summary>
          <ul>
            {left.map(({ path, reason }) => (
              <li key={path}>
                <code>{path}</code> {reason}
              </li>
            ))}
          </ul>
        </details>
      )}
    </section>
  );
}
