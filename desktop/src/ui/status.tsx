// The state of a container as a small mark. Its shape says everything, so that nobody needs colors:
// a disc runs, a ring does not, a dashed one waits for others, a cross has failed, two bars are paused,
// and a question mark waits for somebody. The colors are those of the editor's list of containers.

import { statusWords, type Status } from '../model/status.ts';
import styles from './status.module.css';

/** With `isSaid`, the words next to it say the same, and nobody needs to hear it twice. */
export function StatusMark({ status, size = 10, isSaid = false }: { status: Status; size?: number; isSaid?: boolean }) {
  return (
    <svg className={styles.status} width={size} height={size} viewBox="0 0 10 10" {...(isSaid ? { 'aria-hidden': true } : { role: 'img', 'aria-label': statusWords[status] })}>
      {shape(status)}
    </svg>
  );
}

function shape(status: Status) {
  const ring = { fill: 'none', stroke: 'var(--faint)', strokeWidth: 1.4 };
  switch (status) {
    case 'running':
    case 'healthy':
      return <circle cx="5" cy="5" r="4" fill="var(--good)" />;
    case 'unhealthy':
      return (
        <>
          <circle cx="5" cy="5" r="2.2" fill="var(--bad)" />
          <circle cx="5" cy="5" r="4.2" fill="none" stroke="var(--bad)" strokeWidth="1.2" />
        </>
      );
    case 'paused':
      return <path d="M2.4 1.4h1.9v7.2H2.4zM5.7 1.4h1.9v7.2H5.7z" fill="var(--soft)" />;
    case 'checked':
    case 'again':
    case 'starting':
    case 'stopping':
    case 'restarting':
    case 'removing':
      return <path className={styles.turning} d="M5 1a4 4 0 1 1-3.6 2.2" {...ring} stroke="var(--soft)" strokeLinecap="round" />;
    case 'waiting':
      return <circle cx="5" cy="5" r="3.9" {...ring} strokeDasharray="1.7 1.36" />;
    case 'created':
    case 'exited':
      return <circle cx="5" cy="5" r="3.7" {...ring} />;
    case 'asks':
      // The one of VS Code. It is a little larger than the others, because nobody can read it otherwise.
      return (
        <g transform="translate(-2 -2) scale(0.875)" fill="var(--wait)">
          <path d="M8 11C8.41421 11 8.75 11.3358 8.75 11.75C8.75 12.1642 8.41421 12.5 8 12.5C7.58579 12.5 7.25 12.1642 7.25 11.75C7.25 11.3358 7.58579 11 8 11Z" />
          <path d="M8 4C9.262 4 10.25 4.988 10.25 6.25C10.25 7.333 9.68352 7.89852 9.22852 8.35352C8.82052 8.76052 8.5 9.082 8.5 9.75C8.5 10.026 8.276 10.25 8 10.25C7.724 10.25 7.5 10.026 7.5 9.75C7.5 8.667 8.06648 8.10148 8.52148 7.64648C8.92948 7.23948 9.25 6.918 9.25 6.25C9.25 5.538 8.712 5 8 5C7.288 5 6.75 5.538 6.75 6.25C6.75 6.526 6.526 6.75 6.25 6.75C5.974 6.75 5.75 6.526 5.75 6.25C5.75 4.988 6.738 4 8 4Z" />
          <path fillRule="evenodd" d="M8 1C11.86 1 15 4.14 15 8C15 11.86 11.86 15 8 15C4.14 15 1 11.86 1 8C1 4.14 4.14 1 8 1ZM8 2C4.691 2 2 4.691 2 8C2 11.309 4.691 14 8 14C11.309 14 14 11.309 14 8C14 4.691 11.309 2 8 2Z" />
        </g>
      );
    case 'failed':
      return <path d="M1.7 1.7l6.6 6.6M8.3 1.7 1.7 8.3" fill="none" stroke="var(--bad)" strokeWidth="1.8" strokeLinecap="round" />;
  }
}
