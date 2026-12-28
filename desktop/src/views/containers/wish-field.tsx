// The field where everything begins. It has the cursor all the time, also while the arrows go through the lines
// below it, so whoever knows what they want only types.

import { oneLine } from '@cauldron/shared';
import { useEffect, type KeyboardEvent, type RefObject } from 'react';
import { Field } from '../../ui/field.tsx';
import type { IconName } from '../../ui/icon.tsx';
import styles from './containers.module.css';

interface WishFieldProps {
  text: string;
  onChange(text: string): void;
  label: string;
  placeholder: string;
  icon?: IconName;
  /** Shown in the tooltip. */
  tip?: string;
  /** The ID of the line that Enter takes. */
  chosen: string | undefined;
  onKeyDown(event: KeyboardEvent<HTMLInputElement>): void;
  input: RefObject<HTMLInputElement | null>;
}

export function WishField({ text, onChange, label, placeholder, icon, tip, chosen, onKeyDown, input }: WishFieldProps) {
  useEffect(() => keepCursor(input.current!), [input]);
  return (
    <Field
      ref={input}
      className={styles.field}
      role="combobox"
      aria-expanded={chosen !== undefined}
      aria-activedescendant={chosen}
      aria-label={label}
      placeholder={placeholder}
      icon={icon}
      tip={tip}
      value={text}
      onChange={onChange}
      onKeyDown={onKeyDown}
      onPaste={(event) => {
        const pasted = event.clipboardData.getData('text');
        if (!/[\r\n]/.test(pasted)) return;
        event.preventDefault();
        document.execCommand('insertText', false, oneLine(pasted));
      }}
    />
  );
}

/** The cursor comes when the page does, and back with the first key, but never takes the keyboard from another control. */
function keepCursor(input: HTMLInputElement): () => void {
  const isFree = () => document.activeElement === document.body || document.activeElement === null;
  // The browser would scroll to the field. The page also gets the focus from a click on a row far below, and that row
  // would be gone from under the mouse before the button is up.
  const focus = () => input.focus({ preventScroll: true });
  const onFocus = () => isFree() && focus();
  const onKeyDown = (event: globalThis.KeyboardEvent) => {
    const { key, ctrlKey, metaKey, altKey, target } = event;
    if (altKey || ((ctrlKey || metaKey) && key !== 'Enter') || target === input) return;
    // Menus have shortcuts of their own.
    if (target instanceof Element && target.closest('input, textarea, select, [popover]')) return;
    // A space or Enter presses the button that has the focus. Arrows inside a row belong to the list.
    const inRow = target instanceof Element && !!target.closest('[data-row]');
    const isTyped = (key.length === 1 && key !== ' ') || (key === 'Backspace' && isFree());
    const moves = !inRow && (key === 'ArrowUp' || key === 'ArrowDown' || (isFree() && /^(Enter|ArrowLeft|ArrowRight)$/.test(key)));
    if (isTyped || moves) focus();
    if (!moves) return;
    // The browser writes a letter into the field that has the focus now, but the field does not hear of other keys.
    event.preventDefault();
    event.stopImmediatePropagation();
    input.dispatchEvent(new KeyboardEvent('keydown', { key, ctrlKey, metaKey, bubbles: true, cancelable: true }));
  };
  if (document.hasFocus()) onFocus();
  addEventListener('focus', onFocus);
  addEventListener('keydown', onKeyDown, true);
  return () => {
    removeEventListener('focus', onFocus);
    removeEventListener('keydown', onKeyDown, true);
  };
}
