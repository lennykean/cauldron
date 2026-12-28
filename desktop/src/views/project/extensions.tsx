import type { Environment } from '@cauldron/api-client';
import { useHost } from '../../host/host.ts';
import { Button, IconButton } from '../../ui/button.tsx';
import type { Known } from './known.ts';
import styles from './project.module.css';

/** How many have their names here. All of them are in the list that the button opens. */
const NAMED = 4;

/** What the dev container of a project wants to have in the editor. A stranger has written that, so people decide about it. */
export function Extensions({ environment: { name, extensions = [] }, known }: { environment: Environment; known: Known }) {
  const host = useHost();
  const news = `names ${extensions.join(', ')}`;
  if (!extensions.length || known.has(news)) return null;
  const more = extensions.length - NAMED;
  return (
    <section className={styles.copy}>
      <p>
        Recommended extensions: {extensions.slice(0, NAMED).join(', ')}
        {more > 0 && ` and ${more} more`}{' '}
        {/* Only the window of the project runs the ones that somebody installs. */}
        {host.place === name && (
          <Button link onClick={() => host.do({ action: 'extensions', ids: extensions })}>
            Show
          </Button>
        )}
      </p>
      <IconButton icon="close" label="Close" onClick={() => known.add(news)} />
    </section>
  );
}
