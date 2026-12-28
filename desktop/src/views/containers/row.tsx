// One kind of row for everything: a project, a container, and what is still being made.

import type { KeyboardEvent, MouseEvent, ReactNode } from 'react';
import type { Part } from '../../model/making.ts';
import { IconButton } from '../../ui/button.tsx';
import { classes } from '../../ui/classes.ts';
import { Icon } from '../../ui/icon.tsx';
import { showMenu, type MenuEntry } from '../../ui/menu.tsx';
import styles from './rows.module.css';

interface RowProps {
  id: string;
  /** 2 for a container below its project. */
  level?: 1 | 2;
  /** Whether it is about a whole project. */
  isProject?: boolean;
  /** Whether what is below it can be seen. Undefined if there is nothing. */
  isOpen?: boolean;
  /** The field at the top points to it. */
  isChosen?: boolean;
  lead: ReactNode;
  name: ReactNode;
  /** What it is, for example `built from web/Dockerfile`. */
  about: ReactNode;
  /** The cells after that: numbers, or a bar and words. */
  children: ReactNode;
  /** Buttons for whoever points to it. Those with `data-stays` can always be seen. */
  actions?: ReactNode;
  /** The button that starts or stops it. It can always be seen, and does not move when the others come. */
  start?: ReactNode;
  /** Everything that is possible. */
  menu?: () => MenuEntry[];
  /** With `apart`, in a new tab of the browser. */
  onOpen(apart: boolean): void;
  /** What stands below it: lines, questions, reasons. */
  below?: ReactNode;
}

/** The name of a row in the document. */
export const rowId = (id: string): string => `row ${id}`.replaceAll(' ', '_');

export function Row({ id, level = 1, isProject, isOpen, isChosen, lead, name, about, children, actions, start, menu, onOpen, below }: RowProps) {
  const onClick = (event: MouseEvent) => {
    if ((event.target as Element).closest('button, a, label, input')) return;
    // Whoever selects a text does not want to go anywhere.
    if (getSelection()?.isCollapsed !== false) onOpen(event.metaKey || event.ctrlKey);
  };
  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.target !== event.currentTarget) return;
    if (event.key === 'Enter') onOpen(event.metaKey || event.ctrlKey);
    else if (event.key === 'ContextMenu' || (event.key === 'F10' && event.shiftKey)) menu && showMenu(menu(), event.currentTarget);
    else return;
    event.preventDefault();
    event.stopPropagation();
  };
  return (
    <div className={classes(styles.item, isProject && styles.project, level === 2 && styles.child)}>
      <div
        role="row"
        id={rowId(id)}
        data-row={id}
        aria-level={level}
        aria-expanded={isOpen}
        aria-selected={isChosen}
        className={classes(styles.cells, styles.row, isChosen && styles.chosen)}
        onClick={onClick}
        // The first click has opened it, and the second one should not select a word.
        onMouseDown={(event) => event.detail > 1 && event.preventDefault()}
        onKeyDown={onKeyDown}
        onContextMenu={(event) => {
          if (!menu) return;
          event.preventDefault();
          showMenu(menu(), { x: event.clientX, y: event.clientY });
        }}
      >
        <span role="gridcell" className={styles.lead}>
          {lead}
        </span>
        <span role="gridcell" className={styles.name} data-cut>
          {name}
        </span>
        <span role="gridcell" className={styles.about} data-cut>
          {about}
        </span>
        {children}
        {(actions || start || menu) && (
          <span role="gridcell" className={styles.actions}>
            {actions}
            {start}
            {menu && <IconButton icon="more" label="More" data-stays="" onClick={({ currentTarget }) => showMenu(menu(), currentTarget)} />}
          </span>
        )}
      </div>
      {below}
    </div>
  );
}

/** The layers of a download, as wide as they are large, or the steps of a build. */
export function Bar({ parts, className }: { parts: Part[]; className?: string }) {
  const sum = parts.reduce((sum, { size }) => sum + size, 0);
  return (
    <span className={classes(styles.parts, className)} aria-hidden>
      {parts.map(({ size, done, kind }, i) => (
        <i key={i} data-kind={kind} style={{ '--size': Math.max(size / sum, 0.025), '--done': done } as React.CSSProperties} />
      ))}
    </span>
  );
}

/** Shows or hides what is below a row. */
export const Fold = ({ isOpen, label, onFold }: { isOpen: boolean; label: string; onFold(): void }) => (
  <button type="button" className={styles.fold} aria-label={label} onClick={onFold}>
    <Icon name={isOpen ? 'down' : 'right'} />
  </button>
);

/** Instead of numbers, while something is made: how far it is, what happens, and for how long already. */
export function Making({ parts, text, time, state }: { parts: Part[]; text: string; time?: string; state?: string }) {
  return (
    <>
      <span role="gridcell" className={styles.bar}>
        {parts.length > 0 && <Bar parts={parts} />}
      </span>
      <span role="gridcell" className={styles.says} data-state={state}>
        <span data-cut>{text}</span>
        {time && <output>{time}</output>}
      </span>
    </>
  );
}
