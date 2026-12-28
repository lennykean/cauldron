// Uses the page with the mouse and the keyboard, as a person does. In a film, one can see the pointer,
// and everything happens slowly enough to follow it.
import type { ElementHandle, Page } from '../../editor/node_modules/puppeteer-core/lib/types.js';
import { sleep } from '../../editor/tests/harness.mjs';

export class Person {
  readonly #page: Page;
  readonly #isFilmed: boolean;
  #at = { x: 700, y: 880 };

  constructor(page: Page, isFilmed: boolean) {
    this.#page = page;
    this.#isFilmed = isFilmed;
  }

  /** Clicks in the middle of an element, near its left end, or on what is left of it, whichever frame it is in. Returns when that was, as in `performance.now()`. */
  async click(element: ElementHandle<Element>, options: { at?: 'left' | 'before' } = {}): Promise<number> {
    await element.scrollIntoView();
    const box = await element.boundingBox();
    if (!box) throw new Error('Nobody can click on something that is not visible');
    const x = { left: Math.min(24, box.width / 2), before: -8, middle: box.width / 2 }[options.at ?? 'middle'];
    const to = { x: box.x + x, y: box.y + box.height / 2 };
    await this.#move(to);
    const time = performance.now();
    await this.#page.mouse.down();
    if (this.#isFilmed) await this.#page.evaluate(press);
    await this.#page.mouse.up();
    await this.look(250);
    return time;
  }

  async type(text: string): Promise<void> {
    await this.#page.keyboard.type(text, { delay: this.#isFilmed ? 45 : 0 });
  }

  /** Tells whoever watches the film what comes now. */
  async say(text: string): Promise<void> {
    if (!this.#isFilmed) return;
    await this.#page.evaluate(showText, text);
    await sleep(1200);
  }

  /** Takes a moment to look at something. Only a film needs that. */
  async look(ms: number): Promise<void> {
    if (this.#isFilmed) await sleep(ms);
  }

  async #move(to: { x: number; y: number }): Promise<void> {
    if (!this.#isFilmed) return this.#page.mouse.move(to.x, to.y);
    const { x, y } = this.#at;
    const steps = Math.max(8, Math.round(Math.hypot(to.x - x, to.y - y) / 25));
    for (let step = 1; step <= steps; step++) {
      // Slow at both ends.
      const part = (1 - Math.cos((Math.PI * step) / steps)) / 2;
      const [nextX, nextY] = [x + (to.x - x) * part, y + (to.y - y) * part];
      await Promise.all([this.#page.mouse.move(nextX, nextY), this.#page.evaluate(showPointer, nextX, nextY)]);
      await sleep(12);
    }
    this.#at = to;
  }
}

// These run in the page. It allows no HTML from strings.

function showText(text: string): void {
  const line = document.createElement('div');
  line.textContent = text;
  Object.assign(line.style, {
    position: 'fixed', bottom: '44px', left: '50%', translate: '-50%', zIndex: '2147483646', pointerEvents: 'none',
    padding: '11px 22px', borderRadius: '99px', background: '#171226f2', color: '#fff', boxShadow: '0 6px 30px #0008, 0 0 0 1px #ffffff2e',
    font: '500 19px system-ui', whiteSpace: 'nowrap',
  });
  document.documentElement.append(line);
  const show = line.animate({ opacity: [0, 1, 1, 0], offset: [0, 0.06, 0.92, 1] }, 4000);
  show.onfinish = () => line.remove();
}

function showPointer(x: number, y: number): void {
  let pointer = document.querySelector<SVGSVGElement>('#story-pointer');
  if (!pointer) {
    const make = <Name extends 'svg' | 'path' | 'circle'>(name: Name, attributes: Record<string, string>) => {
      const element = document.createElementNS('http://www.w3.org/2000/svg', name);
      for (const [key, value] of Object.entries(attributes)) element.setAttribute(key, value);
      return element;
    };
    pointer = make('svg', { id: 'story-pointer', width: '60', height: '60', viewBox: '-20 -20 60 60' });
    pointer.append(
      make('circle', { r: '16', fill: 'none', stroke: '#fff', 'stroke-width': '3', opacity: '0' }),
      make('path', { d: 'M0 0V17l4.2-3.6 2.7 6.3 3-1.3-2.7-6.2 5.6-.5Z', fill: '#111', stroke: '#fff', 'stroke-width': '1.4', 'stroke-linejoin': 'round' }),
    );
    Object.assign(pointer.style, { position: 'fixed', left: '-20px', top: '-20px', zIndex: '2147483647', pointerEvents: 'none' });
    document.documentElement.append(pointer);
  }
  pointer.style.translate = `${x}px ${y}px`;
}

function press(): void {
  document.querySelector('#story-pointer circle')?.animate({ opacity: [0.9, 0], transform: ['scale(.3)', 'scale(1)'] }, 380);
}
