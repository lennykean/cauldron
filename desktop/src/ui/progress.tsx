import { Icon } from './icon.tsx';
import styles from './progress.module.css';

/** The thin line that VS Code has above a view that waits. It only comes if the wait is long. */
export function Waiting({ label = 'Loading' }: { label?: string }) {
  return (
    <div className={styles.line} role="progressbar" aria-label={label}>
      <i />
    </div>
  );
}

/** For something that goes on, next to words that say what. */
export const Spinner = () => (
  <span className={styles.spinner}>
    <Icon name="busy" />
  </span>
);
