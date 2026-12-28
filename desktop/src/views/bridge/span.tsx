import { useEffect, useMemo, useRef, useState } from 'react';
import { nameOf } from '@cauldron/shared';
import type { Stage } from '../../model/bridge.ts';
import { computer } from '../../model/computer.ts';
import { useLists, useMachine, useRecorder } from '../../model/engine.ts';
import type { MachineRecorder, Picture } from '../../model/machine.ts';
import { isRunning, statusOf } from '../../model/status.ts';
import { useWidth } from '../../ui/use-width.ts';
import { MachineClock } from '../map/clock.ts';
import type { Place } from '../map/layout.ts';
import { Easel, useDrawing, type Motif, type Painted } from '../map/easel.ts';
import type { Palette } from '../map/palette.ts';
import type { Frame } from '../map/renderer.ts';
import { HEIGHT, NEXT_TO, planOf, sideOf, type Plan, type Side } from './plan.ts';
import styles from './span.module.css';
import { Strand } from './strand.ts';

const words: Record<Side, string> = { internet: 'Internet', pc: `This ${computer}`, network: 'Your network' };
const NOTHING = 'Nothing runs';
/** Longer names end with an ellipsis. */
const LONGEST = 110;

/** The bridge as a picture. All of it is also in words on this page, so screen readers leave it out. */
export function Span({ stage }: { stage: Stage }) {
  const recorder = useRecorder();
  const { containers } = useLists();
  const box = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const width = useWidth(box);
  const { drawing, problem, attempt } = useDrawing(canvas, (element) => new Drawing(element, recorder));
  const usesNetwork = useMachine(hasPrivate, 'latest');
  const [hasNetwork, setHasNetwork] = useState(false);
  if (usesNetwork && !hasNetwork) setHasNetwork(true);

  // The oldest one is on top, so that a new one does not move all others.
  const running = useMemo(() => containers.filter((container) => isRunning(statusOf(container))).sort((a, b) => a.Created - b.Created), [containers]);
  const plan = useMemo(() => {
    const names = Math.min(LONGEST, widthOf(running.length ? running.map(nameOf) : [NOTHING]));
    return planOf(running.length, width, hasNetwork ? ['internet', 'pc', 'network'] : ['internet', 'pc'], names);
  }, [running, width, hasNetwork]);
  useEffect(() => {
    if (width) drawing?.show(stage, plan, running.map(({ Id }) => Id));
  }, [drawing, stage, plan, running, width]);

  if (problem) return null;
  const nextTo = ({ x, y }: Place) => ({ top: y, right: width - x + plan.radius + NEXT_TO, maxWidth: LONGEST });
  return (
    <div ref={box} className={styles.span} data-stage={stage} style={{ height: HEIGHT }} aria-hidden>
      <canvas key={attempt} ref={canvas} />
      {width > 0 && (
        <>
          {plan.hasNames &&
            running.map((container, i) => (
              <span key={container.Id} className={styles.name} style={nextTo(plan.pots[i]!)}>
                {nameOf(container)}
              </span>
            ))}
          {plan.hasNames && running.length === 0 && (
            <span className={styles.name} style={nextTo(plan.empty)}>
              {NOTHING}
            </span>
          )}
          {[...plan.sides].map(([side, { x, y }]) => (
            <span key={side} className={styles.side} style={{ top: y, left: x + 11 }}>
              {words[side]}
            </span>
          ))}
        </>
      )}
    </div>
  );
}

let pen: OffscreenCanvasRenderingContext2D | undefined;

/** How wide the longest of these names is, in the font of the page. */
function widthOf(names: string[]): number {
  pen ??= new OffscreenCanvas(1, 1).getContext('2d')!;
  const { fontFamily } = getComputedStyle(document.body);
  pen.font = `12px ${fontFamily}`;
  return Math.ceil(Math.max(...names.map((name) => pen!.measureText(name).width)));
}

/** Whether a container uses the bridge to reach something in the network of this PC. */
const hasPrivate = (picture: Picture | undefined): boolean =>
  !!picture?.machine.connections.some(({ through, published, server }) => through === 'cauldron-bridge' && published === null && sideOf(server.address) === 'network');

/** The strand in a canvas. */
class Drawing implements Motif {
  readonly #strand = new Strand();
  readonly #clock = new MachineClock();
  readonly #recorder: MachineRecorder;
  readonly #easel: Easel;
  readonly #stop: () => void;
  readonly #view = { x: 0, y: 0, zoom: 1 };

  constructor(canvas: HTMLCanvasElement, recorder: MachineRecorder) {
    this.#recorder = recorder;
    this.#strand.still = matchMedia('(prefers-reduced-motion: reduce)').matches;
    this.#easel = new Easel(canvas, this);
    this.#stop = recorder.latest.subscribe(() => this.#feed());
    this.#feed();
  }

  close(): void {
    this.#stop();
    this.#easel.close();
  }

  show(stage: Stage, plan: Plan, ids: readonly string[]): void {
    this.#strand.show(stage, plan, ids);
    this.#easel.wake();
  }

  #feed(): void {
    const picture = this.#recorder.latest.get();
    if (!picture) return;
    this.#clock.hear(picture.machine.time);
    this.#strand.feed(picture);
    // Behind another tab of the browser, there are no frames, and what is over would pile up.
    if (document.hidden) this.#strand.step(this.#clock.now, 0);
    this.#easel.wake();
  }

  resize(width: number, height: number): void {
    Object.assign(this.#view, { x: width / 2, y: height / 2 });
  }

  paint(frame: Frame, palette: Palette, passed: number): Painted {
    const time = this.#clock.now;
    const isMoving = this.#strand.step(time, passed);
    this.#strand.paint(frame, palette, time);
    return { view: this.#view, cloth: 0, isMoving };
  }
}
