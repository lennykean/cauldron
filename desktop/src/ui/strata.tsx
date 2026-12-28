// An image as what it is: layers on top of each other, the oldest at the bottom. The edge of each
// layer comes from its digest, so every image has a picture of its own, and always the same one.

import { useEffect, useLayoutEffect, useRef, type ReactNode } from 'react';
import { color, css, mix, whenThemeChanges, type Color } from './colors.ts';
import styles from './strata.module.css';

export interface Stratum {
  /** Its digest. */
  id: string;
  /** In bytes. It decides how thick the layer is. */
  size: number | undefined;
  /** `empty` is only an outline, `filling` receives data, and `settling` turns into stone. Both have a progress. */
  state: 'empty' | 'filling' | 'settling' | 'stone';
  /** From 0 to 1. */
  progress?: number;
  content?: ReactNode;
}

/** The lowest comes first, and is drawn at the bottom. */
export function Strata({ layers, label }: { layers: Stratum[]; label: string }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const list = useRef<HTMLOListElement>(null);
  const painter = useRef<Painter>(undefined);
  useEffect(() => {
    painter.current = new Painter(canvas.current!, list.current!);
    painter.current.show(latest.current);
    return () => painter.current?.stop();
  }, []);
  const latest = useRef(layers);
  latest.current = layers;
  useLayoutEffect(() => painter.current?.show(layers), [layers]);
  return (
    <div className={styles.strata}>
      <canvas ref={canvas} aria-hidden />
      <ol ref={list} aria-label={label} reversed>
        {layers.toReversed().map((layer) => (
          <li key={layer.id} data-id={layer.id} style={{ minHeight: thickness(layer.size) }}>
            {layer.content}
          </li>
        ))}
      </ol>
    </div>
  );
}

/** In pixels. Between the smallest and the biggest layers are six orders of magnitude, so this counts the digits. */
const thickness = (size = 0) => Math.round(27 + 9 * Math.log2(1 + size / 1e6));

/** What is on the screen now. It follows the real state a little slower, so that nothing jumps. */
interface Shown {
  layer: Stratum;
  filled: number;
  settled: number;
  /** When it became complete. */
  flash: number;
  edge: (x: number) => number;
  tone: number;
  tint: Color;
}

/** How long it takes to come close to the real state, in milliseconds. */
const LAG = 110;
const FLASH = 900;
/** How far the edges go up and down. */
const WAVE = 4;

class Painter {
  readonly #canvas: HTMLCanvasElement;
  readonly #list: HTMLOListElement;
  readonly #shown = new Map<string, Shown>();
  readonly #stops: (() => void)[];
  #frame = 0;
  #last = 0;

  constructor(canvas: HTMLCanvasElement, list: HTMLOListElement) {
    this.#canvas = canvas;
    this.#list = list;
    const observer = new ResizeObserver(() => this.#wake());
    observer.observe(list);
    this.#stops = [() => observer.disconnect(), whenThemeChanges(() => this.#wake())];
  }

  stop(): void {
    cancelAnimationFrame(this.#frame);
    this.#stops.forEach((stop) => stop());
  }

  show(layers: Stratum[]): void {
    let below = 0;
    for (const layer of layers) {
      const known = this.#shown.get(layer.id);
      const tone = known?.tone ?? toneOf(layer.id, below);
      below = tone;
      if (!known) {
        // What is there from the beginning does not need to arrive.
        const done = layer.state === 'stone' ? 1 : 0;
        this.#shown.set(layer.id, { layer, filled: done, settled: done, flash: -Infinity, edge: edgeOf(layer.id), tone, tint: TINTS[Math.floor(chance(`tint ${layer.id}`).next().value * TINTS.length)]! });
        continue;
      }
      if (layer.state === 'stone' && known.layer.state !== 'stone') known.flash = performance.now();
      known.layer = layer;
    }
    for (const id of this.#shown.keys()) if (!layers.some((layer) => layer.id === id)) this.#shown.delete(id);
    this.#wake();
  }

  #wake(): void {
    if (this.#frame) return;
    this.#last = performance.now();
    this.#frame = requestAnimationFrame(this.#step);
  }

  readonly #step = (now: number): void => {
    const share = 1 - Math.exp(-Math.min(100, now - this.#last) / LAG);
    this.#last = now;
    let moves = false;
    for (const shown of this.#shown.values()) {
      const { state, progress = 0 } = shown.layer;
      const filled = state === 'empty' ? 0 : state === 'filling' ? progress : 1;
      const settled = state === 'stone' ? 1 : state === 'settling' ? progress : 0;
      for (const [name, target] of [['filled', filled], ['settled', settled]] as const) {
        const rest = target - shown[name];
        if (Math.abs(rest) < 0.002) shown[name] = target;
        else {
          shown[name] += rest * share;
          moves = true;
        }
      }
      moves ||= now - shown.flash < FLASH;
    }
    this.#draw(now);
    this.#frame = moves ? requestAnimationFrame(this.#step) : 0;
  };

  #draw(now: number): void {
    const { clientWidth: width, clientHeight: height } = this.#list;
    const [w, h] = [Math.round(width * devicePixelRatio), Math.round(height * devicePixelRatio)];
    if (!w || !h) return;
    if (this.#canvas.width !== w || this.#canvas.height !== h) [this.#canvas.width, this.#canvas.height] = [w, h];
    const pen = this.#canvas.getContext('2d')!;
    pen.setTransform(devicePixelRatio, 0, 0, devicePixelRatio, 0, 0);
    pen.clearRect(0, 0, width, height);
    const [ground, ink, water] = [color('--ground'), color('--vscode-foreground'), color('--reply')];
    // From the top to the bottom, because each layer covers the lower edge of the one above.
    for (const element of this.#list.children as HTMLCollectionOf<HTMLElement>) {
      const shown = this.#shown.get(element.dataset.id!);
      if (!shown) continue;
      const [top, bottom] = [element.offsetTop + WAVE, element.offsetTop + element.offsetHeight + 2 * WAVE];
      const area = (from: number, to: number) => {
        const path = new Path2D();
        for (let x = from; ; x = Math.min(to, x + 4)) {
          path.lineTo(x, top + shown.edge(x));
          if (x >= to) break;
        }
        path.lineTo(to, bottom);
        path.lineTo(from, bottom);
        return path;
      };
      const flash = Math.max(0, 1 - (now - shown.flash) / FLASH) ** 2;
      const stone = mix(mix(ground, ink, shown.tone + flash * 0.16), shown.tint, 0.09);
      const fill = (from: number, to: number, ink: Color) => {
        if (to - from < 0.5) return;
        pen.fillStyle = css(ink);
        pen.fill(area(from, to));
      };
      const [filled, settled] = [shown.filled * width, shown.settled * width];
      // Opaque, also where nothing is yet. It covers the edge of the layer above.
      fill(0, width, ground);
      fill(settled, filled, mix(ground, water, 0.34));
      fill(0, settled, stone);
      if (element.offsetHeight > 40 && settled > 0) this.#grain(pen, shown, settled, top, element.offsetHeight, css(ink, 0.05));
      for (const [x, front] of [[filled, water], [settled, mix(stone, ink, 0.5)]] as const) {
        if (x < 1 || x > width - 1) continue;
        pen.fillStyle = css(front);
        pen.fillRect(x - 1, top + shown.edge(x), 1.5, bottom - top);
      }
      pen.strokeStyle = shown.filled < 1 ? css(ink, 0.2) : css(shown.settled < 1 ? mix(ground, water, 0.6) : mix(stone, ink, 0.12 + flash * 0.3));
      pen.lineWidth = 1;
      const edge = new Path2D();
      for (let x = 0; x <= width; x += 4) edge.lineTo(x, top + shown.edge(x));
      pen.stroke(edge);
    }
  }

  /** Thick layers have fine lines inside, which follow the edge. */
  #grain(pen: CanvasRenderingContext2D, shown: Shown, width: number, top: number, height: number, ink: string): void {
    pen.strokeStyle = ink;
    pen.lineWidth = 1;
    for (let depth = 9; depth < height - 4; depth += 9) {
      const line = new Path2D();
      const calm = 1 - (depth / height) * 0.75;
      for (let x = 0; x <= width; x += 6) line.lineTo(x, top + depth + shown.edge(x + depth * 3) * calm);
      pen.stroke(line);
    }
  }
}

/** Clay, moss, slate and sand. So little of them that one feels it more than one sees it. */
const TINTS: Color[] = [
  [0.62, 0.42, 0.3, 1],
  [0.45, 0.5, 0.3, 1],
  [0.36, 0.46, 0.6, 1],
  [0.66, 0.56, 0.34, 1],
];

/** Numbers between 0 and 1 that belong to a text. */
function* chance(text: string): Generator<number, never> {
  let state = 2166136261;
  for (let i = 0; i < text.length; i++) state = Math.imul(state ^ text.charCodeAt(i), 16777619);
  for (;;) {
    state = Math.imul(state ^ (state >>> 15), 2246822507) + 0x9e3779b9;
    yield ((state ^ (state >>> 13)) >>> 0) / 2 ** 32;
  }
}

function edgeOf(id: string): (x: number) => number {
  const random = chance(id);
  const waves = [560, 210, 73].map((length, i) => ({ speed: (2 * Math.PI) / (length * (0.7 + 0.6 * random.next().value)), phase: random.next().value * 2 * Math.PI, high: [0.6, 0.3, 0.1][i]! }));
  return (x) => WAVE * waves.reduce((sum, { speed, phase, high }) => sum + high * Math.sin(x * speed + phase), 0);
}

/** How much a layer stands out from the ground. Neighbors always differ. */
function toneOf(id: string, below: number): number {
  const tone = 0.07 + 0.11 * chance(`tone ${id}`).next().value;
  return Math.abs(tone - below) >= 0.03 ? tone : tone > 0.125 ? tone - 0.045 : tone + 0.045;
}
