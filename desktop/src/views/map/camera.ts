// Which part of the network is in the window. It has its own units; a zoom of 1 shows them as pixels.

import type { Bounds, Place } from './layout.ts';

export interface View {
  x: number;
  y: number;
  zoom: number;
}

const CLOSEST = 4;
const FARTHEST = 0.12;
/** One container alone does not fill the window. */
const FIT_CLOSEST = 1.45;

/** In pixels, for what lies over the picture. */
export interface Edges {
  top: number;
  right: number;
  bottom: number;
  left: number;
}

export class Camera implements View {
  x = 0;
  y = 0;
  zoom = 1;
  width = 1;
  height = 1;
  /** The picture always fits into the window, until somebody moves it. */
  free = false;
  #target: View = { x: 0, y: 0, zoom: 1 };

  resize(width: number, height: number): void {
    this.width = Math.max(1, width);
    this.height = Math.max(1, height);
  }

  /** Shows everything, in the part of the window that is free. */
  fit({ left, top, right, bottom }: Bounds, edges: Edges, atOnce: boolean): void {
    const [width, height] = [this.width - edges.left - edges.right, this.height - edges.top - edges.bottom];
    const zoom = Math.min(FIT_CLOSEST, Math.max(1, width) / Math.max(1, right - left), Math.max(1, height) / Math.max(1, bottom - top));
    this.#target = { x: (left + right) / 2 + (edges.right - edges.left) / 2 / zoom, y: (top + bottom) / 2 + (edges.bottom - edges.top) / 2 / zoom, zoom };
    this.free = false;
    if (atOnce) this.jump();
  }

  /** Moves by pixels, together with the pointer. */
  pan(dx: number, dy: number): void {
    this.free = true;
    this.#target.x -= dx / this.zoom;
    this.#target.y -= dy / this.zoom;
    this.x -= dx / this.zoom;
    this.y -= dy / this.zoom;
  }

  /** Closer or farther, while the point below the pointer stays where it is. */
  scale(factor: number, at: Place = { x: this.width / 2, y: this.height / 2 }): void {
    this.free = true;
    const fixed = { x: this.#target.x + (at.x - this.width / 2) / this.#target.zoom, y: this.#target.y + (at.y - this.height / 2) / this.#target.zoom };
    const zoom = Math.min(CLOSEST, Math.max(FARTHEST, this.#target.zoom * factor));
    this.#target = { x: fixed.x - (at.x - this.width / 2) / zoom, y: fixed.y - (at.y - this.height / 2) / zoom, zoom };
  }

  jump(): void {
    ({ x: this.x, y: this.y, zoom: this.zoom } = this.#target);
  }

  /** False when it has arrived. */
  step(passed: number): boolean {
    const share = 1 - Math.exp(-passed / 90);
    const target = this.#target;
    const far = Math.hypot(target.x - this.x, target.y - this.y) * this.zoom + Math.abs(Math.log(target.zoom / this.zoom)) * 400;
    if (far < 0.1) {
      this.jump();
      return false;
    }
    this.x += (target.x - this.x) * share;
    this.y += (target.y - this.y) * share;
    this.zoom *= (target.zoom / this.zoom) ** share;
    return true;
  }

  toScreen({ x, y }: Place): Place {
    return { x: (x - this.x) * this.zoom + this.width / 2, y: (y - this.y) * this.zoom + this.height / 2 };
  }

  toPlace({ x, y }: Place): Place {
    return { x: (x - this.width / 2) / this.zoom + this.x, y: (y - this.height / 2) / this.zoom + this.y };
  }
}
