import type { Environment } from '@cauldron/api-client';
import type { LinePlace } from '../../model/places.ts';
import { Button, IconButton } from '../../ui/button.tsx';
import type { Known } from './known.ts';
import styles from './project.module.css';

/** The container is not everything that the files ask for. Without this, somebody looks for the reason in their code. */
export function LeftOut({ environment, known, onFile }: { environment: Environment; known: Known; onFile(place: LinePlace): void }) {
  return (environment.leftOut ?? []).map(({ from, parts }) => {
    const text = parts.join(', ');
    // If there is something else the next time, they have not read it yet.
    const news = `${from}: ${text}`;
    if (known.has(news)) return null;
    return (
      <section key={from} className={styles.copy}>
        <p>
          Ignored in{' '}
          {from === environment.configuration ? (
            <Button link onClick={() => onFile({ path: from, line: 1 })}>
              {from}
            </Button>
          ) : (
            from
          )}
          : {text}
        </p>
        <IconButton icon="close" label="Close" onClick={() => known.add(news)} />
      </section>
    );
  });
}
