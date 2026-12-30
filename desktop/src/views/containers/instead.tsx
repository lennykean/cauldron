// When there is no such image: what Docker Hub has instead. Below a row, below the field, and on the page that runs images.

import { searchTermOf } from '@cauldron/shared';
import { useHost } from '../../host/host.ts';
import { descriptionOf, nearestKnown, worthOffering } from '../../model/known-images.ts';
import { missingImage } from '../../model/making.ts';
import { useSearch } from '../../model/use-search.ts';
import { Button } from '../../ui/button.tsx';
import { classes } from '../../ui/classes.ts';
import { DownloadActions } from '../download-actions.tsx';
import styles from './instead.module.css';

const MOST = 3;

interface InsteadProps {
  image: string;
  /** Starts another one in place of this one. */
  onRun(image: string): void;
  className?: string;
}

export function Instead({ image, onRun, className }: InsteadProps) {
  const host = useHost();
  const term = searchTermOf(image);
  const { found, searching } = useSearch(term);
  // A search for a typing mistake finds nothing, or only the mistakes of others.
  const near = nearestKnown(image);
  const others = searching ? [] : worthOffering(found).filter(({ name }) => name !== image && name !== near);
  const offers = [...(near ? [{ name: near, description: descriptionOf(near) }] : []), ...others].slice(0, MOST);
  return (
    <div className={classes(styles.instead, className)}>
      {offers.map(({ name, description }) => (
        <Button key={name} look="outlined" small tip={description} onClick={() => onRun(name)}>
          Run {name}
        </Button>
      ))}
      <Button link onClick={() => host.do({ action: 'open', view: 'run', params: { search: term } })}>
        Search Docker Hub…
      </Button>
    </div>
  );
}

/** Why something has not started that has no row. */
export function NotStarted({ text, onRun, className }: { text: string; onRun(image: string): void; className?: string }) {
  const missing = missingImage(text);
  return (
    <div className={className}>
      <p role="alert">{missing?.reason ?? text}</p>
      <DownloadActions text={text} />
      {missing && <Instead image={missing.image} onRun={onRun} />}
    </div>
  );
}
