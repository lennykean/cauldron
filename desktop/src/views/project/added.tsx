import type { Environment } from '@cauldron/api-client';
import { IconButton } from '../../ui/button.tsx';
import type { Known } from './known.ts';
import styles from './project.module.css';

/** The features of a project are scripts of other people. Who opens it sees where they come from before the first one runs. */
export function Added({ environment: { features = [] }, known }: { environment: Environment; known: Known }) {
  const news = `adds ${features.join(', ')}`;
  if (!features.length || known.has(news)) return null;
  const places = new Map<string, string[]>();
  for (const feature of features) {
    const end = feature.lastIndexOf('/');
    // A folder of the project starts with a slash. Everything else comes from a registry.
    const place = feature.startsWith('/') ? 'the environment' : feature.slice(0, end);
    places.set(place, [...(places.get(place) ?? []), feature.slice(end + 1)]);
  }
  return (
    <section className={styles.copy}>
      <p>
        Runs as root during the build:{' '}
        {[...places].map(([place, names]) => `${names.join(', ')} from ${place}`).join('; ')}
      </p>
      <IconButton icon="close" label="Close" onClick={() => known.add(news)} />
    </section>
  );
}
