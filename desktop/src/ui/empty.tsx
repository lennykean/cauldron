import type { ReactNode } from 'react';
import styles from './empty.module.css';

/** For places without content. Says what belongs here, and offers the first step. */
export function Empty({ title, children, actions }: { title: string; children?: ReactNode; actions?: ReactNode }) {
  return (
    <div className={styles.empty}>
      <h1>{title}</h1>
      {children}
      {actions && <div className={styles.actions}>{actions}</div>}
    </div>
  );
}
