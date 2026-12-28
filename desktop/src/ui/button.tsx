import type { ComponentProps, ReactNode } from 'react';
import styles from './button.module.css';
import { classes } from './classes.ts';
import { Icon, type IconName } from './icon.tsx';

interface ButtonProps extends ComponentProps<'button'> {
  icon?: IconName;
  look?: 'quiet' | 'outlined' | 'solid';
  small?: boolean;
  /** Looks like a link, in the middle of a text. */
  link?: boolean;
  /** Shown in the tooltip. */
  tip?: string;
  children?: ReactNode;
}

export function Button({ icon, look = 'quiet', small, link, tip, className, children, ...props }: ButtonProps) {
  return (
    <button type="button" data-tip={tip} className={link ? classes(styles.link, className) : classes(styles.button, look !== 'quiet' && styles[look], small && styles.small, className)} {...props}>
      {icon && <Icon name={icon} />}
      {children}
    </button>
  );
}

/** Only an icon. The label is its name, and its tooltip. */
export function IconButton({ icon, label, small, className, ...props }: Omit<ButtonProps, 'children' | 'tip' | 'look' | 'link'> & { icon: IconName; label: string }) {
  return (
    <button type="button" aria-label={label} data-tip={label} className={classes(styles.button, styles.square, small && styles.small, className)} {...props}>
      <Icon name={icon} />
    </button>
  );
}
