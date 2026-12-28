// Rows come, go and grow by themselves. The one under a mouse that somebody uses stays where it is, so that a press does
// what they have seen. If that is not possible, a press that is already on its way does nothing, and a press only counts
// for the row that was under the pointer when it went down.

import { listKeys, type ListKeyOptions } from './list-keys.ts';

/** After this time without a movement, nobody is about to press. New rows may come into view then. */
const IN_USE = 2000;
/** As long as somebody needs to see that something else is under the mouse now. */
const NOTICE = 600;
/** A wheel goes on for a moment. */
const WHEEL = 300;

interface TrackedRow {
  element: Element;
  id: string | null;
  y: number;
}

interface PressedRow {
  element: Element;
  id: string | null;
}

const sameRow = (a: { element: Element; id: string | null }, b: { element: Element; id: string | null }): boolean =>
  a.element === b.element && a.id === b.id;

/** For the `ref` of a list whose rows have `data-row`. */
export function keepStill(list: HTMLElement | null): (() => void) | undefined {
  if (!list) return undefined;
  const scroller = scrollerOf(list);
  let mouse: { x: number; y: number; moved: number } | undefined;
  let row: TrackedRow | undefined;
  let pressed: PressedRow | null | undefined;
  let pressBlocked = false;
  let slid = -Infinity;
  let wheeled = -Infinity;

  const rowOf = (target: EventTarget | null): PressedRow | null => {
    const element = target instanceof Element ? target.closest('[data-row]') : null;
    return element && list.contains(element) ? { element, id: element.getAttribute('data-row') } : null;
  };
  const look = () => {
    const element = mouse && document.elementFromPoint(mouse.x, mouse.y)?.closest('[data-row]');
    row = element && list.contains(element) ? { element, id: element.getAttribute('data-row'), y: element.getBoundingClientRect().y } : undefined;
  };
  const onMove = ({ clientX: x, clientY: y, pointerType }: PointerEvent) => {
    if (pointerType !== 'mouse' || (x === mouse?.x && y === mouse.y)) return;
    mouse = { x, y, moved: performance.now() };
    slid = -Infinity;
    look();
  };
  const forget = () => {
    mouse = row = pressed = undefined;
    pressBlocked = false;
  };
  const cancelPress = () => {
    pressed = undefined;
    pressBlocked = false;
  };
  /** The browser calls this before it draws, so nobody sees the row somewhere else. */
  const settle = () => {
    if (!mouse || !row) return;
    const by = () => (row!.element.isConnected && row!.element.getAttribute('data-row') === row!.id ? row!.element.getBoundingClientRect().y - row!.y : Infinity);
    if (performance.now() - mouse.moved < IN_USE && Number.isFinite(by())) scroller.scrollTop += by();
    if (Math.abs(by()) >= 1) slid = performance.now();
    look();
  };
  /** The browser also scrolls by itself, for example when the list has become shorter. */
  const onScroll = () => (performance.now() - wheeled < WHEEL ? look() : settle());
  const onWheel = () => void (wheeled = performance.now());
  /** Catch any remaining layout shift before remembering which row the press began on. */
  const onPointerDown = (event: PointerEvent) => {
    const targetRow = rowOf(event.target);
    if (performance.now() - wheeled < WHEEL) {
      look();
    } else {
      settle();
    }
    pressed = targetRow;
    pressBlocked = performance.now() - slid <= NOTICE;
  };
  const onClick = (event: MouseEvent) => {
    // One from the keyboard or a screen reader is not about a place.
    if (event.detail === 0) return;
    if (performance.now() - wheeled >= WHEEL) settle();
    const down = pressed;
    const wasBlocked = pressBlocked;
    pressed = undefined;
    pressBlocked = false;
    const clicked = rowOf(event.target);
    const wrongRow =
      down !== undefined &&
      ((down === null) !== (clicked === null) ||
        (down !== null && (!down.element.isConnected || !clicked || !sameRow(down, clicked))));
    if (!wasBlocked && !wrongRow && performance.now() - slid > NOTICE) return;
    event.preventDefault();
    event.stopPropagation();
  };

  const sizes = new ResizeObserver(settle);
  sizes.observe(list);
  // Rows can also change places without another height.
  const order = new MutationObserver(settle);
  order.observe(list, { childList: true, subtree: true, attributes: true, attributeFilter: ['data-row'] });
  list.addEventListener('pointermove', onMove);
  list.addEventListener('pointerleave', forget);
  list.addEventListener('pointerdown', onPointerDown, true);
  list.addEventListener('pointercancel', cancelPress, true);
  list.addEventListener('click', onClick, true);
  scroller.addEventListener('scroll', onScroll, { passive: true });
  scroller.addEventListener('wheel', onWheel, { passive: true });
  // Whoever types into the field wants to see what fits, which is at the top.
  document.addEventListener('keydown', forget, true);
  return () => {
    sizes.disconnect();
    order.disconnect();
    list.removeEventListener('pointermove', onMove);
    list.removeEventListener('pointerleave', forget);
    list.removeEventListener('pointerdown', onPointerDown, true);
    list.removeEventListener('pointercancel', cancelPress, true);
    list.removeEventListener('click', onClick, true);
    scroller.removeEventListener('scroll', onScroll);
    scroller.removeEventListener('wheel', onWheel);
    document.removeEventListener('keydown', forget, true);
  };
}

/** Attaches both `keepStill` and `listKeys` to a list whose rows have `data-row`. */
export function attachList(list: HTMLElement | null, options?: ListKeyOptions): (() => void) | undefined {
  const stopStill = keepStill(list);
  const stopKeys = listKeys(list, options);
  if (!stopStill && !stopKeys) return undefined;
  return () => {
    stopStill?.();
    stopKeys?.();
  };
}

function scrollerOf(element: HTMLElement): HTMLElement {
  for (let at = element.parentElement; at; at = at.parentElement) if (/auto|scroll/.test(getComputedStyle(at).overflowY)) return at;
  return document.documentElement;
}
