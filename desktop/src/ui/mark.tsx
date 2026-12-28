// The mark of a container that somebody works in: see extension/shared/src/mark.ts.

import type { Mark as MarkOf } from '@cauldron/shared';
import { Icon } from './icon.tsx';
import styles from './mark.module.css';

export function Mark({ mark: { kind, words } }: { mark: MarkOf }) {
  return (
    <span className={styles.mark} role="img" aria-label={words} data-tip={words}>
      <Icon name={kind === 'environment' ? 'code' : 'terminal'} size={12} />
      <span>{words}</span>
    </span>
  );
}
