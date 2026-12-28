// Shows the scene in a canvas, and lets people move around in it.

import { Cell } from '../../model/cell.ts';
import type { MachineRecorder } from '../../model/machine.ts';
import { Camera, type Edges } from './camera.ts';
import { MachineClock } from './clock.ts';
import { distanceTo } from './curves.ts';
import { Easel, type Motif, type Painted } from './easel.ts';
import type { MapGraph } from './graph.ts';
import type { Place } from './layout.ts';
import type { Palette } from './palette.ts';
import type { Frame } from './renderer.ts';
import { Scene, type Spot } from './scene.ts';
import type { Bundle, Refusal } from './threads.ts';

/** How close to a thread somebody has to point, in pixels. */
const NEAR = 9;

export class Stage implements Motif {
  readonly scene = new Scene();
  readonly camera = new Camera();
  /** For the names, which are elements above the canvas. They change less often than the picture. */
  readonly spots = new Cell<readonly Spot[]>([]);
  readonly refused = new Cell<ReadonlyMap<string, Refusal>>(new Map());
  /** True after somebody has moved the picture. */
  readonly isMoved = new Cell(false);
  /** Called after each frame. */
  readonly frames = new Set<() => void>();
  readonly #recorder: MachineRecorder;
  readonly #edges: Edges;
  readonly #easel: Easel;
  readonly #stop: () => void;
  readonly #clock = new MachineClock();
  #isPlaced = false;
  #layout = -1;

  /** `edges` are the parts of the canvas that something else covers. Throws if the browser cannot draw it. */
  constructor(canvas: HTMLCanvasElement, recorder: MachineRecorder, edges: Edges) {
    this.#recorder = recorder;
    this.#edges = edges;
    this.scene.still = matchMedia('(prefers-reduced-motion: reduce)').matches;
    this.#easel = new Easel(canvas, this);
    this.#stop = recorder.latest.subscribe(() => this.#feed());
    this.#feed();
  }

  close(): void {
    this.#stop();
    this.#easel.close();
  }

  show(graph: MapGraph): void {
    this.scene.show(graph);
    this.#easel.wake();
  }

  #feed(): void {
    const picture = this.#recorder.latest.get();
    if (!picture) return;
    this.#clock.hear(picture.machine.time);
    this.scene.feed(picture);
    // Behind another tab of the browser, there are no frames, and what is over would pile up.
    if (document.hidden) this.scene.step(this.#clock.now, 0);
    this.#easel.wake();
  }

  resize(width: number, height: number): void {
    this.camera.resize(width, height);
    const { left, right, top, bottom } = this.#edges;
    this.scene.aspect = Math.max(0.3, (width - left - right) / Math.max(1, height - top - bottom));
    if (!this.camera.free) this.camera.fit(this.scene.bounds, this.#edges, true);
  }

  /** Shows everything again. */
  fit(): void {
    this.camera.fit(this.scene.bounds, this.#edges, false);
    this.isMoved.set(false);
    this.#easel.wake();
  }

  pan(dx: number, dy: number): void {
    this.camera.pan(dx, dy);
    this.isMoved.set(true);
    this.#easel.wake();
  }

  zoom(factor: number, at?: Place): void {
    this.camera.scale(factor, at);
    this.isMoved.set(true);
    this.#easel.wake();
  }

  /** The connections at this place of the window. */
  threadsAt(at: Place): Bundle | undefined {
    const place = this.camera.toPlace(at);
    let nearest: { bundle?: Bundle; distance: number } = { distance: NEAR / this.camera.zoom };
    for (const { bundle, curve } of this.scene.drawn) {
      const distance = distanceTo(curve, place);
      if (distance < nearest.distance) nearest = { bundle, distance };
    }
    return nearest.bundle;
  }

  /** The other connections step back. */
  point(bundle: Bundle | undefined): void {
    if (this.scene.pointed === bundle?.link.id) return;
    this.scene.pointed = bundle?.link.id;
    this.#easel.wake();
  }

  paint(frame: Frame, palette: Palette, passed: number): Painted {
    const { scene, camera } = this;
    const time = this.#clock.now;
    let isMoving = scene.step(time, passed);
    if (scene.layoutVersion !== this.#layout) {
      this.#layout = scene.layoutVersion;
      if (!camera.free) camera.fit(scene.bounds, this.#edges, !this.#isPlaced);
      this.#isPlaced ||= scene.pots.size > 0;
    }
    if (camera.step(passed)) isMoving = true;
    scene.paint(frame, palette, time);
    this.#publish();
    for (const callback of this.frames) callback();
    return { view: camera, cloth: scene.clothVersion, isMoving };
  }

  #publish(): void {
    const spots = [...this.scene.spots.values()];
    const known = this.spots.get();
    if (spots.length !== known.length || spots.some((spot, i) => spot !== known[i])) this.spots.set(spots);
    const { refused } = this.scene;
    const before = this.refused.get();
    if (refused.size !== before.size || [...refused].some(([target, refusal]) => before.get(target) !== refusal)) this.refused.set(refused);
  }
}
