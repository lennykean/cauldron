// Draws the thread: what is spun, the knots, what is wound up, and the fire next to it.

import { color, css, heat, mix, type Color } from '../../ui/colors.ts';
import { TOP, type Knot, type Layout } from './layout.ts';
import { smooth, type Measures, type Yarn } from './yarn.ts';

/** How one strand looks at this moment of an animation. */
export interface StrandLook {
  yarn: Yarn;
  /** Everything above this would be undone, or is a branch that was left. */
  edge: number;
  /** How far the fibers have come apart above the edge, from 0 to 1. */
  loose: number;
  /** How far it still is from its lane. */
  aside(y: number): number;
}

export interface Scene {
  layout: Layout;
  measures: Measures;
  strands: StrandLook[];
  /** Between 0 and 1, or undefined if nobody knows. */
  heatOf(from: number, to: number): number | undefined;
  looked: Knot | undefined;
  /** Where the line goes on that begins at the knot. */
  horizon: number;
  /** Where something is while everything moves to its new place. */
  place(y: number): number;
}

/** How far the fibers are from the middle. */
const THICK = 1.35;
/** The way in which a strand comes apart above its edge. */
export const OPENING = 34;
const FLAME = 2;
const FLAMES_APART = 3;
/** Less than that is a machine that waits. */
const IDLE = 0.09;
export const BALL = 17;
/** From the end of the thread down to the middle of the ball. */
export const BALL_BELOW = BALL + 1;

interface Inks {
  thread: Color;
  /** What is not on the way to the present. */
  dim: Color;
  knot: Color;
  strong: Color;
  focus: Color;
  ground: Color;
}

/** Draws whatever is between `from` and `to`. The canvas begins at `from`. */
export function paint(pen: CanvasRenderingContext2D, scene: Scene, from: number, to: number): void {
  const ground = color('--vscode-editor-background');
  const text = color('--text');
  const inks: Inks = { thread: mix(text, color('--strong'), 0.35), dim: mix(text, ground, 0.58), knot: mix(text, color('--strong'), 0.6), strong: color('--strong'), focus: color('--focus'), ground };
  pen.save();
  pen.translate(0, -from);
  pen.lineCap = 'round';
  pen.lineJoin = 'round';
  fire(pen, scene, from, to);
  const { layout, looked, horizon, measures, place } = scene;
  if (layout.older && layout.bottom + BALL_BELOW + BALL > from) ball(pen, measures.x, place(layout.bottom) + BALL_BELOW, BALL, inks);
  // The thread itself is above the branches.
  for (const strand of scene.strands.toSorted((a, b) => b.yarn.strand.lane - a.yarn.strand.lane)) {
    fibers(pen, scene, strand, inks, from - 20, to + 20);
    ends(pen, scene, strand, inks);
    knots(pen, scene, strand, inks, from - 20, to + 20);
  }
  if (looked) {
    const strand = scene.strands.find(({ yarn }) => yarn.strand === looked.strand);
    const x = strand ? strand.yarn.xAt(looked.y) + strand.aside(looked.y) : measures.x;
    const [y, end] = [place(looked.y), place(horizon)];
    pen.beginPath();
    pen.moveTo(x, y);
    pen.bezierCurveTo(measures.text - 6, y, x + 12, end, measures.text, end);
    pen.lineWidth = 1;
    pen.strokeStyle = css(inks.focus);
    pen.stroke();
    ring(pen, x, y, 6.5, css(inks.focus), css(inks.ground), 2);
    disc(pen, x, place(looked.y), 2.2, css(inks.strong));
  }
  pen.restore();
}

function fire(pen: CanvasRenderingContext2D, { layout, measures, strands, heatOf, place }: Scene, from: number, to: number): void {
  const edge = strands.find(({ yarn }) => yarn.strand.isTrunk)?.edge ?? 0;
  const first = TOP + Math.max(0, Math.floor((from - TOP) / FLAMES_APART)) * FLAMES_APART;
  for (let y = first; y < Math.min(to, layout.bottom); y += FLAMES_APART) {
    const hot = heatOf(layout.timeOf(y + FLAMES_APART), layout.timeOf(y));
    if (hot === undefined || hot < IDLE) continue;
    const length = hot * measures.fire;
    const root = measures.x - 7;
    // Like a flame: hot at the thread, and cooler where it ends.
    const flame = pen.createLinearGradient(root, 0, root - length, 0);
    const share = y < edge ? 0.35 : 1;
    flame.addColorStop(0, css(heat(hot), 0.95 * share));
    flame.addColorStop(0.55, css(heat(hot * 0.75), 0.7 * share));
    flame.addColorStop(1, css(heat(hot * 0.45), 0.25 * share));
    pen.fillStyle = flame;
    pen.fillRect(root - length, place(y), length, FLAME);
  }
}

/** The color of a strand from top to bottom: dim above the edge, and bright below it. */
function shade(pen: CanvasRenderingContext2D, edge: number, above: string, below: string): CanvasGradient {
  const gradient = pen.createLinearGradient(0, edge - OPENING, 0, edge + 2);
  gradient.addColorStop(0, above);
  gradient.addColorStop(1, below);
  return gradient;
}

function fibers(pen: CanvasRenderingContext2D, { place }: Scene, { yarn, edge, loose, aside }: StrandLook, { thread, dim }: Inks, from: number, to: number): void {
  const { top, bottom } = yarn.strand;
  const [begin, end] = [Math.max(top, from), Math.min(bottom, to)];
  if (begin >= end) return;
  const step = 1.5;
  // The same places in every piece of the canvas, so that the pieces fit together.
  const ys: number[] = [begin];
  for (let y = Math.ceil((begin + 0.01) / step) * step; y < end; y += step) ys.push(y);
  ys.push(end);
  const drawn = ys.map((y) => ({ y, x: yarn.xAt(y) + aside(y), turn: yarn.turnsAt(y) * Math.PI, open: loose * smooth((edge - y) / OPENING) }));
  const line = (offset: (point: (typeof drawn)[number]) => number, width: number, ink: Color, share: number) => {
    pen.beginPath();
    for (const point of drawn) pen.lineTo(point.x + offset(point), place(point.y));
    pen.lineWidth = width;
    pen.strokeStyle = shade(pen, edge, css(dim, share * (loose > 0 ? 0.8 : 1)), css(ink, share));
    pen.stroke();
  };
  line(({ y, turn, open }) => -Math.sin(turn) * (THICK + open * 1.6) + open * Math.sin(y / 11 + 2) * 1.6, 1, thread, 0.5);
  line(({ y, turn, open }) => Math.sin(turn) * (THICK + open * 2.4) + open * Math.sin(y / 17) * 1.8, 1, thread, 0.95);
  // A third one that can only be seen where the thread has come apart.
  if (loose > 0.02 && begin < edge) line(({ y, open }) => open * (Math.sin(y / 7.3) * 2.2 + Math.sin(y / 19 + 1) * 2.6), 0.7, thread, 0.45 * loose);
}

/** The present is still being spun, and a branch that was left has come apart at its end. */
function ends(pen: CanvasRenderingContext2D, { layout, place }: Scene, { yarn, edge, aside }: StrandLook, { thread, dim }: Inks): void {
  const { top, bottom, isTrunk, from } = yarn.strand;
  const x = yarn.xAt(top) + aside(top);
  const isBright = top >= edge;
  if (isTrunk) fray(pen, x, place(top), -1, 14, 6, css(isBright ? thread : dim, 0.8));
  else fray(pen, x, place(top), -1, 9, 4, css(isBright ? thread : dim, 0.8));
  // The very first moment, or one from a file.
  if (!from && !(layout.older && bottom >= layout.bottom)) fray(pen, yarn.xAt(bottom), place(bottom), 1, 9, 4, css(dim, 0.8));
}

function fray(pen: CanvasRenderingContext2D, x: number, y: number, direction: 1 | -1, length: number, count: number, ink: string): void {
  pen.strokeStyle = ink;
  pen.lineWidth = 0.8;
  for (let i = 0; i < count; i++) {
    const angle = (i / (count - 1) - 0.5) * 0.95;
    const own = length * (0.62 + 0.38 * Math.abs(Math.sin(i * 7.3 + 1)));
    pen.beginPath();
    pen.moveTo(x, y);
    pen.quadraticCurveTo(x, y + direction * own * 0.6, x + own * Math.sin(angle), y + direction * own * Math.cos(angle));
    pen.stroke();
  }
}

function knots(pen: CanvasRenderingContext2D, { place }: Scene, { yarn, edge, aside }: StrandLook, { knot, dim, strong, ground }: Inks, from: number, to: number): void {
  for (const { moment, y } of yarn.knots) {
    if (y < from || y > to) continue;
    const x = yarn.xAt(y) + aside(y);
    const isBright = y >= edge - 1;
    if (moment.name === null) disc(pen, x, place(y), 1.6, css(isBright ? knot : dim));
    else {
      ring(pen, x, place(y), 4.8, css(isBright ? strong : dim), css(ground), 1.8);
      disc(pen, x, place(y), 1.8, css(isBright ? strong : dim));
    }
  }
}

function disc(pen: CanvasRenderingContext2D, x: number, y: number, radius: number, ink: string): void {
  pen.beginPath();
  pen.arc(x, y, radius, 0, 2 * Math.PI);
  pen.fillStyle = ink;
  pen.fill();
}

function ring(pen: CanvasRenderingContext2D, x: number, y: number, radius: number, ink: string, inside: string, width: number): void {
  disc(pen, x, y, radius, inside);
  pen.lineWidth = width;
  pen.strokeStyle = ink;
  pen.stroke();
}

/** Baba Yaga gives travelers a ball of thread that shows them the way. */
function ball(pen: CanvasRenderingContext2D, x: number, y: number, radius: number, { ground, thread, dim }: Inks): void {
  pen.save();
  disc(pen, x, y, radius, css(ground));
  pen.clip();
  pen.translate(x, y);
  // Three windings, one over the other. Each covers part of the one below it.
  for (const [i, turn] of [-1.05, 0.25, 1.25].entries()) {
    pen.save();
    pen.rotate(turn);
    pen.beginPath();
    pen.ellipse(0, 0, radius, radius * 0.62, 0, 0, 2 * Math.PI);
    pen.fillStyle = css(ground);
    pen.fill();
    pen.lineWidth = 0.9;
    for (let k = -3; k <= 3; k++) {
      const height = (k / 3.4) * radius * 0.62;
      pen.beginPath();
      pen.moveTo(-radius, height * 0.35);
      pen.quadraticCurveTo(0, height * 1.75, radius, height * 0.35);
      pen.strokeStyle = css(mix(dim, thread, i / 2), 0.55 + 0.2 * i);
      pen.stroke();
    }
    pen.restore();
  }
  pen.restore();
  pen.beginPath();
  pen.arc(x, y, radius, 0, 2 * Math.PI);
  pen.lineWidth = 1;
  pen.strokeStyle = css(thread, 0.8);
  pen.stroke();
}
