// One line of what stands below a row: `Its page  localhost:8080`.

import type { ReactNode } from 'react';
import styles from './rows.module.css';

export const Line = ({ title, mono, children }: { title: string; mono?: boolean; children: ReactNode }) => (
  <>
    <dt className={mono ? styles.mono : undefined}>{title}</dt>
    <dd>{children}</dd>
  </>
);
