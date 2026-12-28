// Menus. There is one place that shows them, and `showMenu` opens it at a button or at the pointer.

import { useEffect, useRef } from 'react';
import { Cell } from '../model/cell.ts';
import { useCell } from '../model/use-cell.ts';
import { Icon, type IconName } from './icon.tsx';
import styles from './menu.module.css';

export interface MenuItem {
  label: string;
  icon?: IconName;
  /** Beside the label, for example an address. */
  detail?: string;
  checked?: boolean;
  /** Why it is not possible now. */
  disabled?: string | false;
  run(): void;
}

/** `null` draws a line, and a text is a heading. */
export type MenuEntry = MenuItem | string | null;

type Place = Element | { x: number; y: number };

const current = new Cell<{ entries: MenuEntry[]; place: Place } | undefined>(undefined);

export function showMenu(entries: MenuEntry[], place: Place): void {
  current.set({ entries, place });
}

export function MenuHost() {
  const menu = useCell(current);
  const element = useRef<HTMLDivElement>(null);
  const typed = useRef({ text: '', at: 0 });

  useEffect(() => {
    const box = element.current;
    if (!box || !menu) return;
    const before = document.activeElement;
    box.showPopover();
    const own = box.getBoundingClientRect();
    const { x, y } = position(menu.place, own.width, own.height);
    box.style.left = `${x}px`;
    box.style.top = `${y}px`;
    const button = menu.place instanceof Element ? menu.place : undefined;
    button?.setAttribute('aria-expanded', 'true');
    box.querySelector<HTMLElement>('[role^=menuitem]')?.focus({ preventScroll: true });
    const closed = (event: ToggleEvent) => {
      if (event.newState !== 'closed') return;
      if (current.get() === menu) current.set(undefined);
    };
    box.addEventListener('toggle', closed);
    return () => {
      box.removeEventListener('toggle', closed);
      button?.removeAttribute('aria-expanded');
      if (box.contains(document.activeElement) || document.activeElement === document.body) (before as HTMLElement | null)?.focus?.({ preventScroll: true });
      if (box.matches(':popover-open')) box.hidePopover();
    };
  }, [menu]);

  const onKeyDown = (event: React.KeyboardEvent) => {
    const items = [...(element.current?.querySelectorAll<HTMLElement>('[role^=menuitem]') ?? [])];
    const at = items.indexOf(document.activeElement as HTMLElement);
    const go = (index: number) => items[(index + items.length) % items.length]?.focus();
    if (event.key === 'ArrowDown') go(at + 1);
    else if (event.key === 'ArrowUp') go(at < 0 ? -1 : at - 1);
    else if (event.key === 'Home') go(0);
    else if (event.key === 'End') go(-1);
    else if (event.key === 'Tab') current.set(undefined);
    else if (event.key.length === 1 && event.key !== ' ' && !event.metaKey && !event.ctrlKey) {
      const now = performance.now();
      typed.current = { text: (now - typed.current.at < 600 ? typed.current.text : '') + event.key.toLowerCase(), at: now };
      const found = items.find((item) => item.dataset.label?.toLowerCase().startsWith(typed.current.text));
      found?.focus();
    } else return;
    event.preventDefault();
    event.stopPropagation();
  };

  return (
    <div ref={element} popover="auto" role="menu" className={styles.menu} onKeyDown={onKeyDown} onContextMenu={(event) => event.preventDefault()}>
      {menu?.entries.map((entry, index) =>
        entry === null ? (
          <div key={index} className={styles.line} role="separator" />
        ) : typeof entry === 'string' ? (
          <div key={index} className={styles.heading}>
            {entry}
          </div>
        ) : (
          <button
            key={index}
            type="button"
            role={entry.checked === undefined ? 'menuitem' : 'menuitemradio'}
            aria-checked={entry.checked}
            aria-disabled={!!entry.disabled}
            data-label={entry.label}
            data-tip={entry.disabled || undefined}
            className={styles.item}
            onPointerMove={(event) => event.currentTarget.focus({ preventScroll: true })}
            onClick={() => {
              if (entry.disabled) return;
              current.set(undefined);
              entry.run();
            }}
          >
            {entry.checked ? <Icon name="check" /> : entry.icon ? <Icon name={entry.icon} /> : <span />}
            <span>
              {entry.label} {entry.detail && <span className={styles.detail}>{entry.detail}</span>}
            </span>
          </button>
        ),
      )}
    </div>
  );
}

function position(place: Place, width: number, height: number): { x: number; y: number } {
  const fit = (x: number, y: number) => ({ x: Math.round(Math.max(8, Math.min(x, innerWidth - width - 8))), y: Math.round(Math.max(8, Math.min(y, innerHeight - height - 8))) });
  if (!(place instanceof Element)) return fit(place.x, place.y);
  const box = place.getBoundingClientRect();
  // At the right side of the window, the right edges are aligned.
  const x = box.left + width > innerWidth - 8 ? box.right - width : box.left;
  const below = box.bottom + 4;
  return fit(x, below + height > innerHeight - 8 && box.top - 4 - height > 8 ? box.top - 4 - height : below);
}
