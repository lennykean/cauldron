// Draws in a canvas, but only while something moves. A picture that rests costs nothing.

import { useEffect, useRef, useState, type RefObject } from 'react';
import { whenThemeChanges } from '../../ui/colors.ts';
import type { View } from './camera.ts';
import { readPalette, type Palette } from './palette.ts';
import { Frame, isAbleToDraw, Renderer } from './renderer.ts';

/** A large window on a sharp screen has more pixels than anybody can see. */
const MOST_PIXELS = 7_000_000;
/** Longer pauses, for example behind another tab, are no reason for a jump. */
const LONGEST_STEP = 60;

/** What stands in front of the easel. */
export interface Motif {
  /** How large the canvas is. */
  resize(width: number, height: number): void;
  /** Fills the frame with what there is `passed` milliseconds after the last one. */
  paint(frame: Frame, palette: Palette, passed: number): Painted;
}

export interface Painted {
  view: View;
  /** Another one when the cloth has changed. */
  cloth: number;
  /** Whether the next frame would look different. */
  isMoving: boolean;
}

export class Easel {
  readonly #canvas: HTMLCanvasElement;
  readonly #motif: Motif;
  readonly #renderer: Renderer;
  readonly #frame = new Frame();
  readonly #stops: (() => void)[] = [];
  #palette = readPalette();
  #density = 1;
  #request = 0;
  #before = 0;

  /** Throws if the browser cannot draw in the canvas. */
  constructor(canvas: HTMLCanvasElement, motif: Motif) {
    this.#canvas = canvas;
    this.#motif = motif;
    this.#renderer = new Renderer(canvas);
    const observer = new ResizeObserver(() => this.#resize());
    observer.observe(canvas);
    this.#stops.push(
      () => observer.disconnect(),
      whenThemeChanges(() => {
        this.#palette = readPalette();
        this.wake();
      }),
    );
    this.#resize();
  }

  close(): void {
    for (const stop of this.#stops) stop();
    cancelAnimationFrame(this.#request);
    this.#renderer.close();
  }

  /** Draws until nothing moves any more. */
  wake(): void {
    if (this.#request) return;
    this.#before = performance.now();
    this.#request = requestAnimationFrame(this.#next);
  }

  readonly #next = (now: number): void => {
    const passed = Math.min(LONGEST_STEP, Math.max(0, now - this.#before));
    this.#before = now;
    this.#request = 0;
    if (this.#draw(passed)) this.#request = requestAnimationFrame(this.#next);
  };

  #draw(passed: number): boolean {
    const { view, cloth, isMoving } = this.#motif.paint(this.#frame, this.#palette, passed);
    this.#renderer.draw(this.#frame, cloth, view, this.#density, this.#palette.cloth);
    return isMoving;
  }

  #resize(): void {
    const { clientWidth: width, clientHeight: height } = this.#canvas;
    if (!width || !height) return;
    this.#density = Math.min(devicePixelRatio, Math.sqrt(MOST_PIXELS / (width * height)));
    this.#canvas.width = Math.round(width * this.#density);
    this.#canvas.height = Math.round(height * this.#density);
    this.#motif.resize(width, height);
    // The canvas is empty now, and would flicker until the next frame.
    this.#draw(0);
    this.wake();
  }
}

/** How often to try, one time after the other, and how long to wait before the next one. */
const ATTEMPTS = 6;
const TRY_AGAIN_AFTER = 400;

/**
 * Draws in the canvas what `make` returns. When the graphics card is reset, or too many pages use it, a canvas
 * loses everything and never gets it back. Only a new one does, so the canvas needs `attempt` as its key.
 */
export function useDrawing<T extends { close(): void }>(canvas: RefObject<HTMLCanvasElement | null>, make: (canvas: HTMLCanvasElement) => T): { drawing: T | undefined; problem: string | undefined; attempt: number; tryAgain(): void } {
  const [drawing, setDrawing] = useState<T>();
  const [problem, setProblem] = useState<string>();
  const [attempt, setAttempt] = useState(0);
  /** In a row. A page can lose its canvas often in a week, and get it back each time. */
  const failures = useRef(0);
  const latest = useRef(make);
  latest.current = make;
  useEffect(() => {
    const again = () => setAttempt((attempt) => attempt + 1);
    const element = canvas.current!;
    let drawing: T;
    try {
      drawing = latest.current(element);
    } catch (error) {
      // On a busy PC, or right after a reset, the card may need a moment.
      if (!isAbleToDraw() || ++failures.current >= ATTEMPTS) return setProblem((error as Error).message);
      const timer = setTimeout(again, TRY_AGAIN_AFTER);
      return () => clearTimeout(timer);
    }
    failures.current = 0;
    setDrawing(drawing);
    element.addEventListener('webglcontextlost', again);
    return () => {
      element.removeEventListener('webglcontextlost', again);
      setDrawing(undefined);
      drawing.close();
    };
  }, [canvas, attempt]);
  const tryAgain = () => {
    failures.current = 0;
    setProblem(undefined);
    setAttempt((attempt) => attempt + 1);
  };
  return { drawing, problem, attempt, tryAgain };
}
