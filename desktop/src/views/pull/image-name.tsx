// An image that a search has found: its name, whether Docker looks after it, and how many people like it.

import { count as short } from '../../model/format.ts';
import { Icon } from '../../ui/icon.tsx';
import styles from './image-name.module.css';

export function ImageName({ name, isOfficial }: { name: string; isOfficial: boolean }) {
  return (
    <span className={styles.name}>
      <strong>{name}</strong>
      {isOfficial && (
        <span className={styles.official} data-tip="Official image">
          <Icon name="verified" size={14} />
        </span>
      )}
    </span>
  );
}

export function Stars({ count }: { count: number }) {
  return (
    <span className={styles.stars}>
      {count > 0 && (
        <>
          <Icon name="star" size={12} />
          {short(count)}
        </>
      )}
    </span>
  );
}
