import type { ReactNode } from 'react';
import styles from './rows.module.css';

/** Names and their values. Rows without a value are left out. */
export function Rows({ rows }: { rows: [label: ReactNode, value: ReactNode][] }) {
  return (
    <dl className={styles.rows}>
      {rows
        .filter(([, value]) => value)
        .map(([label, value], i) => (
          <div key={i}>
            <dt>{label}</dt>
            <dd>{value}</dd>
          </div>
        ))}
    </dl>
  );
}
