// One Tab stop for a list of rows, with arrow keys inside: Up and Down between rows,
// Right and Left between a row and its controls, Home and End to the first and last row.

export interface ListKeyOptions {
  /** Selector for the rows inside the list. */
  rowSelector?: string;
  /** Also move between rows with j and k when focus is on a row itself. */
  vimKeys?: boolean;
}

const ROW_SELECTOR = '[data-row]';
const CONTROL_SELECTOR = 'a[href], button, input, select, textarea, [role="button"], [role="link"], [role="checkbox"]';
const OVERLAY_SELECTOR = 'dialog, [role="dialog"], [role="alertdialog"], [popover]';

/** Pure navigation step for a list of rows and the focusable controls inside the current row. */
export function nextListTarget<T>(
  rows: readonly T[],
  rowIndex: number,
  controls: readonly T[],
  controlIndex: number,
  key: string,
  vimKeys = false,
): T | undefined {
  if (rowIndex < 0 || rowIndex >= rows.length) return undefined;
  const row = rows[rowIndex]!;
  if (key === 'ArrowDown' || (vimKeys && controlIndex === -1 && key === 'j')) {
    return rows[Math.min(rows.length - 1, rowIndex + 1)];
  }
  if (key === 'ArrowUp' || (vimKeys && controlIndex === -1 && key === 'k')) {
    return rows[Math.max(0, rowIndex - 1)];
  }
  if (key === 'Home') return rows[0];
  if (key === 'End') return rows[rows.length - 1];
  if (key === 'ArrowRight') {
    if (controlIndex === -1) return controls[0] ?? row;
    return controls[Math.min(controls.length - 1, controlIndex + 1)] ?? row;
  }
  if (key === 'ArrowLeft') {
    if (controlIndex > 0) return controls[controlIndex - 1];
    return row;
  }
  return undefined;
}

/** Picks the row that takes the keyboard when a focused control or row leaves the list: same row if still present, else its neighbour. */
export function fallbackListRow<T>(
  rows: readonly T[],
  activeRow: T | null,
  activeRowKey: string | null,
  rowKeyOf: (row: T) => string | undefined,
  activeRowIndex: number,
): T | undefined {
  if (rows.length === 0) return undefined;
  if (activeRow !== null && rows.includes(activeRow)) return activeRow;
  if (activeRowKey) {
    const byKey = rows.find((row) => rowKeyOf(row) === activeRowKey);
    if (byKey !== undefined) return byKey;
  }
  if (activeRowIndex >= 0) return rows[Math.min(activeRowIndex, rows.length - 1)];
  return rows[0];
}

/** Keeps a single roving Tab stop across all rows and row controls, for use as a React `ref` callback. */
export function listKeys(list: HTMLElement | null, options: ListKeyOptions = {}): (() => void) | undefined {
  if (!list) return undefined;
  const rowSelector = options.rowSelector ?? ROW_SELECTOR;
  const vimKeys = options.vimKeys ?? false;
  let active: HTMLElement | null = null;
  let activeRow: HTMLElement | null = null;
  let activeRowKey: string | null = null;
  let activeRowIndex = -1;
  let activeInView = true;
  let activeQuestion: HTMLElement | null = null;
  let hadFocus = false;
  let fromPointer = false;

  const isManaged = (element: HTMLElement, rows: readonly HTMLElement[]): boolean => {
    if (!list.contains(element) || isInsideOverlay(element, list)) return false;
    if (rows.includes(element)) return true;
    const row = element.closest<HTMLElement>(rowSelector);
    return !!row && rows.includes(row) && focusableControlsOf(row, list, rowSelector).includes(element);
  };

  const remember = (next: HTMLElement | null, rows: readonly HTMLElement[]) => {
    active = next;
    activeRow = next?.closest<HTMLElement>(rowSelector) ?? null;
    activeRowKey = activeRow?.dataset.row || null;
    activeRowIndex = activeRow ? rows.indexOf(activeRow) : -1;
    activeInView = !!activeRow && isInView(activeRow);
  };

  const setActive = (next: HTMLElement | null) => {
    if (active && active !== next && list.contains(active)) setTabIndex(active, -1);
    const rows = allRowsOf(list, rowSelector).filter(isVisible);
    remember(next, rows);
    if (active) setTabIndex(active, 0);
  };

  const sync = () => {
    const allRows = allRowsOf(list, rowSelector);
    const rows = allRows.filter(isVisible);
    const focused = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const focusedQuestion = focused ? questionOf(focused, list, rowSelector) : null;
    const focusedInList = !!focused && isManaged(focused, rows);
    const activeStillManaged = !!active && isManaged(active, rows);
    const questionGone = activeQuestion !== null && !activeQuestion.isConnected;
    if (focusedQuestion) {
      activeQuestion = focusedQuestion.question;
    } else if (questionGone) {
      activeQuestion = null;
    }
    const wasInView = activeRow?.isConnected ? isInView(activeRow) : activeInView;
    const droppedToBody = focused === null || focused === document.body;
    const wasLost =
      hadFocus &&
      !focusedInList &&
      !focusedQuestion &&
      document.hasFocus() &&
      ((questionGone && droppedToBody) || (active !== null && !activeStillManaged && (droppedToBody || focused === active)));

    let next: HTMLElement | null = null;
    if (focusedQuestion) {
      next = focusedQuestion.row;
    } else if (focusedInList) {
      next = focused;
      hadFocus = true;
    } else if (activeStillManaged) {
      next = active;
    } else {
      next = fallbackListRow(rows, activeRow, activeRowKey, (row) => row.dataset.row, activeRowIndex) ?? null;
    }

    remember(next, rows);

    for (const row of allRows) {
      setTabIndex(row, row === active ? 0 : -1);
      for (const control of allControlsOf(row, list, rowSelector)) {
        setTabIndex(control, control === active ? 0 : -1);
      }
    }

    if (wasLost) {
      if (next) {
        next.focus({ preventScroll: true });
        if (wasInView) next.scrollIntoView({ block: 'nearest' });
      } else {
        hadFocus = false;
      }
    }
  };

  const onPointerDown = () => {
    fromPointer = true;
  };

  const onWindowKeyDown = () => {
    fromPointer = false;
  };

  const onScroll = () => {
    if (activeRow?.isConnected) activeInView = isInView(activeRow);
  };

  const onFocusIn = ({ target }: FocusEvent) => {
    if (!(target instanceof HTMLElement)) return;
    const question = questionOf(target, list, rowSelector);
    if (question) {
      activeQuestion = question.question;
      hadFocus = !fromPointer;
      setActive(question.row);
      return;
    }
    if (isInsideOverlay(target, list)) return;
    const row = target.closest<HTMLElement>(rowSelector);
    if (!row || !list.contains(row) || isInsideOverlay(row, list)) return;
    if (target !== row && !allControlsOf(row, list, rowSelector).includes(target)) return;
    activeQuestion = null;
    hadFocus = !fromPointer;
    setActive(target);
  };

  const onFocusOut = ({ relatedTarget }: FocusEvent) => {
    if (relatedTarget instanceof Element) {
      if (questionOf(relatedTarget, list, rowSelector)) return;
      if (!list.contains(relatedTarget) || isInsideOverlay(relatedTarget, list)) {
        activeQuestion = null;
        hadFocus = false;
      }
      return;
    }
    // Blink fires focusout before detaching a focused node from its parent, so wait one microtask to see
    // whether active actually left the list or focus deliberately moved to empty space while active stayed usable.
    queueMicrotask(() => {
      const current = document.activeElement;
      if (current instanceof HTMLElement && list.contains(current) && (!isInsideOverlay(current, list) || questionOf(current, list, rowSelector))) return;
      if (activeQuestion) {
        if (!activeQuestion.isConnected) return;
        activeQuestion = null;
        hadFocus = false;
        return;
      }
      const rows = allRowsOf(list, rowSelector).filter(isVisible);
      if (active && isManaged(active, rows)) hadFocus = false;
    });
  };

  const onKeyDown = (event: KeyboardEvent) => {
    fromPointer = false;
    if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return;
    const { target } = event;
    if (!(target instanceof HTMLElement) || isInsideOverlay(target, list) || isTextControl(target)) return;
    const row = target.closest<HTMLElement>(rowSelector);
    if (!row || !list.contains(row) || isInsideOverlay(row, list)) return;
    hadFocus = true;
    const rows = allRowsOf(list, rowSelector).filter(isVisible);
    const rowIndex = rows.indexOf(row);
    if (rowIndex < 0) return;
    const controls = focusableControlsOf(row, list, rowSelector);
    const controlIndex = target === row ? -1 : controls.indexOf(target);
    if (target !== row && controlIndex < 0) return;
    const next = nextListTarget(rows, rowIndex, controls, controlIndex, event.key, vimKeys);
    if (!next) return;
    event.preventDefault();
    event.stopPropagation();
    if (next !== target) {
      setActive(next);
      next.focus({ preventScroll: true });
      next.scrollIntoView({ block: 'nearest' });
    }
  };

  sync();
  const observer = new MutationObserver(sync);
  observer.observe(list, { childList: true, subtree: true, attributes: true, attributeFilter: ['disabled', 'hidden', 'data-row'] });
  list.addEventListener('pointerdown', onPointerDown, true);
  window.addEventListener('keydown', onWindowKeyDown, true);
  document.addEventListener('scroll', onScroll, { capture: true, passive: true });
  list.addEventListener('focusin', onFocusIn);
  list.addEventListener('focusout', onFocusOut);
  list.addEventListener('keydown', onKeyDown);
  return () => {
    observer.disconnect();
    list.removeEventListener('pointerdown', onPointerDown, true);
    window.removeEventListener('keydown', onWindowKeyDown, true);
    document.removeEventListener('scroll', onScroll, true);
    list.removeEventListener('focusin', onFocusIn);
    list.removeEventListener('focusout', onFocusOut);
    list.removeEventListener('keydown', onKeyDown);
  };
}

/** An inline question (`role="alertdialog"`) rendered below a row counts as belonging to that row. */
function questionOf(element: Element, list: HTMLElement, rowSelector: string): { question: HTMLElement; row: HTMLElement } | null {
  const question = element.closest<HTMLElement>('[role="alertdialog"]');
  if (!question || question === list || !list.contains(question)) return null;
  for (let node = question.parentElement; node && node !== list; node = node.parentElement) {
    const row = [...node.children].find((child): child is HTMLElement => child instanceof HTMLElement && child.matches(rowSelector));
    if (row) return { question, row };
  }
  return null;
}

/** Whether any part of `element` is visible inside the viewport and its clipping scroll ancestors. */
function isInView(element: HTMLElement): boolean {
  const rect = element.getBoundingClientRect();
  if (rect.height === 0 && rect.width === 0) return false;
  let top = 0;
  let bottom = window.innerHeight;
  for (let parent = element.parentElement; parent; parent = parent.parentElement) {
    const { overflowY } = getComputedStyle(parent);
    if (overflowY === 'auto' || overflowY === 'scroll' || overflowY === 'hidden' || overflowY === 'clip') {
      const clip = parent.getBoundingClientRect();
      top = Math.max(top, clip.top);
      bottom = Math.min(bottom, clip.bottom);
    }
  }
  return rect.bottom > top && rect.top < bottom;
}

function isInsideOverlay(element: Element, root: HTMLElement): boolean {
  const overlay = element.closest(OVERLAY_SELECTOR);
  return overlay !== null && overlay !== root && root.contains(overlay);
}

function isTextControl(element: Element): boolean {
  return (
    element instanceof HTMLTextAreaElement ||
    element instanceof HTMLSelectElement ||
    (element instanceof HTMLInputElement && !['checkbox', 'radio', 'button', 'submit', 'reset'].includes(element.type))
  );
}

function isVisible(element: HTMLElement): boolean {
  return !element.hidden && element.getClientRects().length > 0 && getComputedStyle(element).visibility !== 'hidden';
}

function allRowsOf(list: HTMLElement, rowSelector: string): HTMLElement[] {
  return [...list.querySelectorAll<HTMLElement>(rowSelector)].filter((row) => !isInsideOverlay(row, list));
}

function allControlsOf(row: HTMLElement, list: HTMLElement, rowSelector: string): HTMLElement[] {
  return [...row.querySelectorAll<HTMLElement>(CONTROL_SELECTOR)].filter(
    (control) => !isInsideOverlay(control, list) && control.closest(rowSelector) === row,
  );
}

function focusableControlsOf(row: HTMLElement, list: HTMLElement, rowSelector: string): HTMLElement[] {
  return allControlsOf(row, list, rowSelector).filter((control) => !control.matches(':disabled') && isVisible(control));
}

function setTabIndex(element: HTMLElement, value: 0 | -1): void {
  const wanted = String(value);
  if (element.getAttribute('tabindex') !== wanted) element.tabIndex = value;
}
