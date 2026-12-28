// Keep the status to one line to leave room for the list above the terminal.

import type { ReactNode } from 'react';
import { classes } from '../../ui/classes.ts';
import { Icon, type IconName } from '../../ui/icon.tsx';
import styles from './containers.module.css';

interface FootLineProps {
  label: string;
  icon: IconName;
  /** Somebody has to do something. */
  isWarning?: boolean;
  /** The point of it. */
  text: string;
  /** Details on hover. */
  whole: string;
  /** The full status and its details when only part of the status fits. */
  clipped?: string;
  /** Move a long action below the status in narrow panes. */
  wrapAction?: boolean;
  /** Buttons. */
  children?: ReactNode;
}

export const FootLine = ({ label, icon, isWarning, text, whole, clipped, wrapAction, children }: FootLineProps) => (
  <div className={classes(styles.foot, isWarning && styles.warning, wrapAction && styles.wrapAction)} role="note" aria-label={label}>
    <Icon name={icon} />
    <span tabIndex={clipped ? 0 : undefined} data-tip={whole} data-tip-clipped={clipped} aria-description={whole}>
      {text}
    </span>
    {children}
  </div>
);
