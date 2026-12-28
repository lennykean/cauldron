import type { ReactNode } from 'react';
import styles from './page.module.css';

interface PageProps {
  title: string;
  actions?: ReactNode;
  /** A few short facts below the title. */
  meta?: ReactNode;
  children: ReactNode;
  /** Next to the rest if there is room, and otherwise below. */
  aside?: ReactNode;
}

/** A page about one thing. */
export function Page({ title, actions, meta, children, aside }: PageProps) {
  return (
    <div className={styles.page}>
      <header className={styles.header}>
        <h1>{title}</h1>
        <div className={styles.actions}>{actions}</div>
        {meta !== undefined && <div className={styles.meta}>{meta}</div>}
      </header>
      <div className={aside ? styles.columns : undefined}>
        {children}
        {aside && <aside className={styles.aside}>{aside}</aside>}
      </div>
    </div>
  );
}

export function PageSection({ title, note, children }: { title: string; note?: ReactNode; children: ReactNode }) {
  return (
    <section className={styles.section}>
      <h2>
        {title}
        {note && <span>{note}</span>}
      </h2>
      {children}
    </section>
  );
}
