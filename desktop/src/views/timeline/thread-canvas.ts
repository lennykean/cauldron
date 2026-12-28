// Keeps the picture of the thread up to date. Only what can be seen is drawn, and only when something
// has changed. After a change, everything moves to its new place, and then it stands still again.

import { whenThemeChanges } from '../../ui/colors.ts';
import { TOP, wayBack, type Knot, type Layout } from './layout.ts';
import { OPENING, paint, type Scene, type StrandLook } from './paint.ts';
import { smooth, spin, type Measures, type Yarn } from './yarn.ts';

export interface Picture {
  layout: Layout;
  measures: Measures;
  heatOf: Scene['heatOf'];
  /** What people look at, and where the line leads that begins there. Undefined is the present. */
  looked: Knot | undefined;
  horizon: number;
}

/** A canvas can only have so many pixels, and most of a long thread is out of sight. */
const TILE = 800;
const MARGIN = 60;
/** How fast the edge follows the pointer: after this many milliseconds, a third of the way is left. */
const FOLLOW = 55;
/** The new thread is spun, and the old one falls aside. */
const FALL = 520;
/** Rows make room for a new one. */
const SHIFT = 220;

interface State {
  edge: number;
  target: number;
  pace: number;
  loose: number;
  /** Where it was before it fell aside, from the top. Empty if it has not moved. */
  was: { y: number; x: number }[];
}

export class ThreadCanvas {
  readonly #box: HTMLElement;
  readonly #scroller: HTMLElement;
  readonly #tiles: { canvas: HTMLCanvasElement; isOld: boolean }[] = [];
  readonly #states = new Map<string, State>();
  readonly #still = matchMedia('(prefers-reduced-motion: reduce)');
  readonly #stops: (() => void)[];
  #picture: Picture | undefined;
  #yarns: Yarn[] = [];
  #shift = { by: 0, from: Infinity, began: 0 };
  #fell = 0;
  #frame = 0;
  #last = 0;

  constructor(box: HTMLElement, scroller: HTMLElement) {
    this.#box = box;
    this.#scroller = scroller;
    const redraw = () => this.#redraw();
    const scrolled = () => this.#ask();
    const observer = new ResizeObserver(redraw);
    observer.observe(scroller);
    scroller.addEventListener('scroll', scrolled, { passive: true });
    this.#stops = [whenThemeChanges(redraw), () => observer.disconnect(), () => scroller.removeEventListener('scroll', scrolled), () => cancelAnimationFrame(this.#frame)];
  }

  close(): void {
    for (const stop of this.#stops) stop();
  }

  show(picture: Picture): void {
    const before = this.#picture;
    const yarnsBefore = this.#yarns;
    this.#picture = picture;
    const isNew = before?.layout !== picture.layout || before.measures !== picture.measures;
    if (isNew) {
      this.#yarns = spin(picture.layout, picture.measures);
      // One more branch makes it wider, but between a side bar and a wide tab, nothing is in the same place.
      if (before && before.measures.lane === picture.measures.lane && !this.#still.matches) this.#moveFrom(before, yarnsBefore);
    }
    this.#aim(picture, before);
    this.#redraw();
  }

  /** Works out from where everything has to move. */
  #moveFrom(before: Picture, yarns: Yarn[]): void {
    const now = performance.now();
    const { layout } = this.#picture!;
    const row = layout.rows.find(({ key }) => !key.startsWith('ago ') && before.layout.rows.some((row) => row.key === key));
    const by = row ? row.y - before.layout.rows.find(({ key }) => key === row.key)!.y : 0;
    if (by !== 0) {
      // Whoever looks at old moments does not want them to move.
      if (this.#scroller.scrollTop > TOP) this.#scroller.scrollTop += by;
      else this.#shift = { by: by + this.#shiftNow(now), from: row!.y, began: now };
    }

    const [old, own] = [yarnsBy(yarns), yarnsBy(this.#yarns)];
    const places = new Map(before.layout.knots.map((knot) => [knot.moment.id, knot]));
    let hasFallen = false;
    // A strand comes after the one that it splits off from, and stays connected to it.
    for (const yarn of this.#yarns) {
      const { strand } = yarn;
      const known = layout.knots.flatMap(({ moment, y, strand: { id } }) => {
        const place = id === strand.id ? places.get(moment.id) : undefined;
        return place ? [{ y, x: old.get(place.strand.id)!.xAt(place.y), wasTrunk: place.strand.isTrunk }] : [];
      });
      const from = strand.from && own.get(strand.from.strand.id);
      const end = from ? wasAt(this.#states.get(from.strand.id)?.was ?? [], from, strand.bottom) : yarn.xAt(strand.bottom);
      const was = [...known, { y: strand.bottom, x: end }];
      if (known.length === 0 || !was.some(({ x, y }) => Math.abs(x - yarn.xAt(y)) > 1)) continue;
      hasFallen = true;
      this.#states.set(strand.id, { ...this.#stateOf(strand.id, strand.bottom), was, loose: !strand.isTrunk && known.some(({ wasTrunk }) => wasTrunk) ? 1 : 0 });
    }
    if (!hasFallen) return;
    this.#fell = now;
    // The new thread goes on from the moment where the machine is now, and is spun up to the present.
    const looked = before.looked && layout.knots.find(({ moment }) => moment.id === before.looked!.moment.id);
    const trunk = layout.strands.find(({ isTrunk }) => isTrunk)!;
    if (looked) Object.assign(this.#stateOf(trunk.id, 0), { edge: looked.y, pace: FALL / 3 });
  }

  /** Whatever leads to the moment that people look at is bright, and the rest is not. */
  #aim({ layout, looked }: Picture, before: Picture | undefined): void {
    const present = layout.strands.find(({ isTrunk }) => isTrunk)!;
    const edges = new Map<string, number>();
    let y = looked ? looked.y : 0;
    for (const { strand } of wayBack(looked?.strand ?? present)) {
      edges.set(strand.id, y);
      y = strand.from ? layout.yOf(strand.from.moment.time) : 0;
    }
    for (const { id, bottom, from } of layout.strands) {
      // Other branches get dark where they leave the thread, or are dark from the beginning if it is.
      const isFromBright = from && bottom >= (edges.get(from.strand.id) ?? Infinity);
      const edge = edges.get(id) ?? (isFromBright ? bottom : bottom + OPENING);
      const state = this.#stateOf(id, edge);
      state.target = edge;
      if (!before || this.#still.matches) state.edge = state.target;
      // Pointing at something else is quick, whatever went on before.
      if (looked) state.pace = FOLLOW;
    }
    for (const id of [...this.#states.keys()]) if (!layout.strands.some((strand) => strand.id === id)) this.#states.delete(id);
  }

  #stateOf(id: string, edge: number): State {
    let state = this.#states.get(id);
    if (!state) this.#states.set(id, (state = { edge, target: edge, pace: FOLLOW, loose: 0, was: [] }));
    return state;
  }

  #shiftNow(now: number): number {
    const left = 1 - Math.min(1, (now - this.#shift.began) / SHIFT);
    return this.#shift.by * left ** 3;
  }

  #redraw(): void {
    for (const tile of this.#tiles) tile.isOld = true;
    this.#ask();
  }

  #ask(): void {
    if (this.#frame === 0) this.#frame = requestAnimationFrame((now) => this.#draw(now));
  }

  #draw(now: number): void {
    this.#frame = 0;
    const picture = this.#picture;
    if (!picture) return;
    const passed = Math.min(50, now - this.#last);
    this.#last = now;

    let isMoving = false;
    for (const state of this.#states.values()) {
      const left = state.target - state.edge;
      if (Math.abs(left) < 0.5) {
        state.edge = state.target;
        state.pace = FOLLOW;
      } else {
        state.edge += left * (1 - Math.exp(-passed / state.pace));
        isMoving = true;
      }
    }
    const fallen = Math.min(1, (now - this.#fell) / FALL);
    const shift = this.#shiftNow(now);
    if (fallen < 1 || shift !== 0) isMoving = true;
    else for (const state of this.#states.values()) state.was = [];
    this.#box.style.setProperty('--shift', `${-shift}px`);

    if (isMoving) for (const tile of this.#tiles) tile.isOld = true;
    this.#paint(picture, 1 - smooth(fallen), shift);
    if (isMoving) this.#ask();
    else this.#last = 0;
  }

  #paint({ layout, measures, heatOf, looked, horizon }: Picture, left: number, shift: number): void {
    const strands = this.#yarns.map((yarn): StrandLook => {
      const { edge, loose, was } = this.#states.get(yarn.strand.id)!;
      return { yarn, edge, loose: yarn.strand.isTrunk ? 1 : loose * left, aside: (y) => (left === 0 ? 0 : left * (wasAt(was, yarn, y) - yarn.xAt(y))) };
    });
    const { from } = this.#shift;
    const place = (y: number) => (shift === 0 ? y : y - shift * Math.min(1, Math.max(0, (y - TOP) / (from - TOP))));
    const scene: Scene = { layout, measures, strands, heatOf, looked, horizon, place };

    const height = this.#box.clientHeight;
    this.#fit(height);
    const [first, last] = [this.#scroller.scrollTop - MARGIN, this.#scroller.scrollTop + this.#scroller.clientHeight + MARGIN];
    for (const [i, tile] of this.#tiles.entries()) {
      const top = i * TILE;
      const own = Math.min(TILE, height - top);
      if (!tile.isOld || top + own < first || top > last) continue;
      tile.isOld = false;
      const density = devicePixelRatio;
      const [w, h] = [Math.round(measures.width * density), Math.round(own * density)];
      if (tile.canvas.width !== w || tile.canvas.height !== h) {
        [tile.canvas.width, tile.canvas.height] = [w, h];
        Object.assign(tile.canvas.style, { top: `${top}px`, width: `${measures.width}px`, height: `${own}px` });
      }
      const pen = tile.canvas.getContext('2d')!;
      pen.setTransform(density, 0, 0, density, 0, 0);
      pen.clearRect(0, 0, measures.width, own);
      paint(pen, scene, top, top + own);
    }
  }

  #fit(height: number): void {
    const count = Math.ceil(height / TILE);
    while (this.#tiles.length > count) this.#tiles.pop()!.canvas.remove();
    while (this.#tiles.length < count) {
      const canvas = document.createElement('canvas');
      canvas.style.position = 'absolute';
      canvas.style.left = '0';
      this.#box.append(canvas);
      this.#tiles.push({ canvas, isOld: true });
    }
  }
}

const yarnsBy = (yarns: Yarn[]): Map<string, Yarn> => new Map(yarns.map((yarn) => [yarn.strand.id, yarn]));

/** Where the strand was at this height, also between its moments. */
function wasAt(was: State['was'], yarn: Yarn, y: number): number {
  if (was.length === 0) return yarn.xAt(y);
  const next = was.findIndex((place) => place.y >= y);
  if (next <= 0) return was.at(next)!.x;
  const [a, b] = [was[next - 1]!, was[next]!];
  return a.x + ((b.x - a.x) * (y - a.y)) / Math.max(1, b.y - a.y);
}
