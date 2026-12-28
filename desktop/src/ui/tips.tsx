// One tooltip for the whole page. Anything with `data-tip` has one, and anything with `data-cut` if there was no room
// for all of its text. A `data-tip-clipped` override includes the full label when it does not fit.

import { useEffect, useRef, useState } from 'react';
import styles from './tips.module.css';

const WAIT = 450;
/** While somebody looks at one tooltip after the other, there is no need to wait again. */
const WARM = 400;
/** A focus so soon after a key comes from it. A field that has the focus from the beginning does not need its tooltip yet. */
const BY_KEY = 500;
const GAP = 6;

export function Tips() {
  const element = useRef<HTMLDivElement>(null);
  const [content, setContent] = useState<{ text: string; target: Element }>();

  useEffect(() => {
    let target: Element | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let hidden = 0;
    let pressed = -Infinity;
    const hide = () => {
      clearTimeout(timer);
      if (target && element.current?.matches(':popover-open')) hidden = performance.now();
      target = undefined;
      setContent(undefined);
    };
    const consider = (next: Element | null, wait: number) => {
      if (next === target) return;
      hide();
      if (!next) return;
      const text = tipFor(next);
      if (!text) return;
      target = next;
      const show = () => next.isConnected && setContent({ text, target: next });
      timer = setTimeout(show, performance.now() - hidden < WARM ? 0 : wait);
    };
    const over = (event: PointerEvent) => event.pointerType !== 'touch' && consider(closest(event.target), WAIT);
    const focus = (event: FocusEvent) => event.target instanceof Element && event.target.matches(':focus-visible') && performance.now() - pressed < BY_KEY && consider(closest(event.target), WAIT);
    const press = () => void (pressed = performance.now());
    const options = { capture: true, passive: true };
    document.addEventListener('keydown', press, options);
    document.addEventListener('pointerover', over, options);
    document.addEventListener('focusin', focus, options);
    for (const type of ['pointerdown', 'keydown', 'wheel', 'focusout'] as const) document.addEventListener(type, hide, options);
    return () => {
      clearTimeout(timer);
      document.removeEventListener('keydown', press, options);
      document.removeEventListener('pointerover', over, options);
      document.removeEventListener('focusin', focus, options);
      for (const type of ['pointerdown', 'keydown', 'wheel', 'focusout'] as const) document.removeEventListener(type, hide, options);
    };
  }, []);

  useEffect(() => {
    const tip = element.current;
    if (!tip) return;
    if (!content) return tip.matches(':popover-open') ? tip.hidePopover() : undefined;
    if (!tip.matches(':popover-open')) tip.showPopover();
    const [box, own] = [content.target.getBoundingClientRect(), tip.getBoundingClientRect()];
    const below = box.bottom + GAP + own.height < innerHeight;
    const x = Math.min(innerWidth - own.width - GAP, Math.max(GAP, box.left + box.width / 2 - own.width / 2));
    tip.style.transform = `translate(${Math.round(x)}px, ${Math.round(below ? box.bottom + GAP : box.top - GAP - own.height)}px)`;
    tip.style.left = tip.style.top = '0';
  }, [content]);

  return (
    <div ref={element} popover="manual" role="tooltip" className={styles.tip}>
      {content?.text}
    </div>
  );
}

const closest = (target: EventTarget | null) => (target instanceof Element ? target.closest('[data-tip], [data-cut]') : null);

function tipFor(target: Element) {
  const tip = target.getAttribute('data-tip');
  const clipped = target.getAttribute('data-tip-clipped');
  if (tip !== null && clipped === null) return tip;
  return target.scrollWidth > target.clientWidth ? clipped ?? target.textContent : tip;
}

