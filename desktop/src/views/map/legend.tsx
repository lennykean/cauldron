import styles from './legend.module.css';

/** What the marks in the picture mean. */
export function Legend() {
  return (
    <ul className={styles.legend} aria-label="Legend">
      <li data-tip="CPU time of a process">
        <span>Idle</span>
        <i className={styles.heat} />
        <span>1 CPU</span>
      </li>
      <li data-tip="A bubble is a process, its size is the memory">
        <svg width="26" height="12" aria-hidden>
          <circle cx="4" cy="6" r="2.5" />
          <circle cx="18" cy="6" r="5" />
        </svg>
        <span>Memory</span>
      </li>
      <li data-tip="Data between containers, slowed down">
        <i className={styles.request} />
        <span>Request</span>
        <i className={styles.reply} />
        <span>Reply</span>
      </li>
    </ul>
  );
}
