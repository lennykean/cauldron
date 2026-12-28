// The names in the picture. They are elements, so that they are sharp, and work with the keyboard and
// with screen readers. The stage says where they are.

import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type PointerEvent, type RefObject } from 'react';
import { useHost } from '../../host/host.ts';
import { useRecorder } from '../../model/engine.ts';
import { memory, percent } from '../../model/format.ts';
import { isRunning, statusWords } from '../../model/status.ts';
import { useCell } from '../../model/use-cell.ts';
import { StatusMark } from '../../ui/status.tsx';
import { toShow } from '../port-link.tsx';
import { ContainerCard, ThreadCard } from './details.tsx';
import type { MapContainer, MapGraph, MapNetwork } from './graph.ts';
import type { Place } from './layout.ts';
import styles from './map.module.css';
import type { Spot } from './scene.ts';
import type { Stage } from './stage.ts';
import type { Bundle, Refusal } from './threads.ts';

/** So long somebody has to stay on a container before its card opens. */
const WAIT = 180;

export function Labels({ stage, graph }: { stage: Stage; graph: MapGraph }) {
  const element = useRef<HTMLDivElement>(null);
  const spots = useCell(stage.spots);
  const refused = useCell(stage.refused);
  const [container, setContainer] = useDelayed<string>(WAIT);
  const [thread, setThread] = useState<{ bundle: Bundle; at: Place }>();
  const look = (at: Place | undefined) => {
    const bundle = at && stage.threadsAt(at);
    stage.point(bundle);
    setThread(bundle && { bundle, at });
  };
  const moving = useMoving(stage, element, look);
  // Text does not get smaller with the picture. So there is less of it.
  useFrames(stage, () => {
    const { zoom } = stage.camera;
    const detail = zoom > 0.78 ? 'numbers' : zoom > 0.4 ? 'names' : 'none';
    if (element.current!.dataset.detail !== detail) element.current!.dataset.detail = detail;
  });
  const shown = graph.containers.find(({ id }) => id === container);
  return (
    <>
      <div ref={element} className={styles.labels} data-moving={moving.active || undefined} {...moving.handlers}>
        {graph.networks.map((network) => (
          <NetworkName key={network.id} stage={stage} network={network} />
        ))}
        {graph.containers.map((each) => (
          <ContainerName key={each.id} stage={stage} container={each} refusal={refused.get(each.id)} onPoint={setContainer} />
        ))}
        {spots.map((spot) => (
          <SpotName key={spot.id} stage={stage} spot={spot} refusal={refused.get(spot.id)} />
        ))}
      </div>
      {shown && !moving.active && <ContainerCard key={shown.id} stage={stage} container={shown} graph={graph} />}
      {thread && !shown && !moving.active && <ThreadCard stage={stage} graph={graph} {...thread} />}
    </>
  );
}

/** Calls back after each frame, and once before the element shows. */
export function useFrames(stage: Stage, callback: () => void): void {
  useLayoutEffect(() => {
    callback();
    stage.frames.add(callback);
    return () => void stage.frames.delete(callback);
  });
}

/** Keeps the element at its place in the picture. Undefined hides it. */
function usePlace<E extends HTMLElement>(stage: Stage, find: () => (Place & { shown?: number; radius?: number }) | undefined): RefObject<E | null> {
  const element = useRef<E>(null);
  useFrames(stage, () => {
    const place = find();
    const { style } = element.current!;
    style.visibility = place ? 'visible' : 'hidden';
    if (!place) return;
    const { x, y } = stage.camera.toScreen(place);
    style.transform = `translate(${x.toFixed(1)}px, ${y.toFixed(1)}px)`;
    if (place.shown !== undefined) style.opacity = place.shown.toFixed(2);
    if (place.radius) style.setProperty('--radius', `${(place.radius * stage.camera.zoom).toFixed(1)}px`);
  });
  return element;
}

function ContainerName({ stage, container, refusal, onPoint }: { stage: Stage; container: MapContainer; refusal: Refusal | undefined; onPoint(id: string | undefined, atOnce?: boolean): void }) {
  const host = useHost();
  const { id, name, label, mark, status } = container;
  const element = usePlace<HTMLButtonElement>(stage, () => stage.scene.pots.get(id));
  // The disc of a container that runs says nothing that the picture does not say.
  const isPlain = status === 'running' || status === 'healthy';
  return (
    <button
      ref={element}
      className={styles.container}
      aria-label={[name, ...(mark ? [mark.words] : []), statusWords[status], ...(refusal ? [reasonOf(refusal)] : [])].join(', ')}
      onClick={() => host.do({ action: 'open', view: 'container', params: { container: id } })}
      onPointerEnter={(event) => event.pointerType !== 'touch' && onPoint(id)}
      onPointerLeave={() => onPoint(undefined)}
      onFocus={(event) => event.currentTarget.matches(':focus-visible') && onPoint(id, true)}
      onBlur={() => onPoint(undefined)}
    >
      <span className={styles.name}>
        <span>
          {!isPlain && <StatusMark status={status} size={9} />}
          {label}
        </span>
        {mark && <small>{mark.words}</small>}
        <Note container={container} refusal={refusal} />
      </span>
    </button>
  );
}

/** Below the name: what went wrong, or what the container uses. */
function Note({ container: { id, status, exitCode }, refusal }: { container: MapContainer; refusal: Refusal | undefined }) {
  const load = useCell(useRecorder().calm)?.containers.get(id);
  if (status === 'failed') return <strong className={styles.refused}>Exit code {exitCode}</strong>;
  if (refusal) return <strong className={styles.refused}>{reasonOf(refusal)}</strong>;
  if (status === 'unhealthy') return <strong className={styles.refused}>Not healthy</strong>;
  if (!isRunning(status)) return <small>{statusWords[status]}</small>;
  return <small>{load ? `${percent(load.cpu)}, ${memory(load.memory)}` : '\u00a0'}</small>;
}

function NetworkName({ stage, network: { id, label } }: { stage: Stage; network: MapNetwork }) {
  const host = useHost();
  const element = usePlace<HTMLButtonElement>(stage, () => stage.scene.topOf(id));
  return (
    <button ref={element} className={styles.network} data-tip={label === 'bridge' ? 'Default network, without host names' : 'Open Network'} onClick={() => host.do({ action: 'open', view: 'network', params: { network: id } })}>
      <span>{label === 'bridge' ? 'bridge' : label}</span>
    </button>
  );
}

function SpotName({ stage, spot: { id, kind, label }, refusal }: { stage: Stage; spot: Spot; refusal: Refusal | undefined }) {
  const host = useHost();
  const element = usePlace<HTMLDivElement>(stage, () => stage.scene.spots.get(id));
  if (kind === 'host') {
    return (
      <div ref={element} className={styles.host}>
        <span>
          <span>{label}</span>
          {refusal && (
            <strong className={styles.refused}>
              {reasonOf(refusal)}
              {needsBridge(refusal) && (
                <button className={styles.link} onClick={() => host.do({ action: 'bridge', on: true })}>
                  Turn On
                </button>
              )}
            </strong>
          )}
        </span>
      </div>
    );
  }
  return (
    <div ref={element} className={styles.port}>
      <button data-tip={`Open localhost:${label}`} aria-label={`localhost:${label}`} onClick={() => host.do(toShow({ port: Number(label) }))}>
        <span>localhost</span>:{label}
      </button>
    </div>
  );
}

/** Without cauldron-bridge, nothing outside has a route, except for websites on port 80. Addresses without a name are mostly containers in other networks. */
const needsBridge = ({ connection: { server, error } }: Refusal): boolean => !server.container && error === 'ENETUNREACH' && server.name !== null;

function reasonOf(refusal: Refusal): string {
  const { port } = refusal.connection.server;
  if (needsBridge(refusal)) return `Port ${port} needs cauldron-bridge`;
  switch (refusal.connection.error) {
    case 'ECONNREFUSED':
      return refusal.link ? `Nothing listens on port ${port}` : `Nothing here listens on port ${port}`;
    case 'ETIMEDOUT':
      return `Port ${port} does not answer`;
    default:
      return `Port ${port} cannot be reached`;
  }
}

/** A value that is only set after a while. */
function useDelayed<T>(wait: number): [T | undefined, (value: T | undefined, atOnce?: boolean) => void] {
  const [value, setValue] = useState<T>();
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const set = (next: T | undefined, atOnce = next === undefined) => {
    clearTimeout(timer.current);
    if (atOnce) setValue(next);
    else timer.current = setTimeout(() => setValue(next), wait);
  };
  return [value, set];
}

const STEP = 60;
const KEYS: Record<string, (stage: Stage) => void> = {
  '+': (stage) => stage.zoom(1.4),
  '=': (stage) => stage.zoom(1.4),
  '-': (stage) => stage.zoom(1 / 1.4),
  '0': (stage) => stage.fit(),
  ArrowLeft: (stage) => stage.pan(STEP, 0),
  ArrowRight: (stage) => stage.pan(-STEP, 0),
  ArrowUp: (stage) => stage.pan(0, STEP),
  ArrowDown: (stage) => stage.pan(0, -STEP),
};

/** Two fingers or the pressed button move the picture, and pinching makes it larger. `look` is called while the pointer only points. */
function useMoving(stage: Stage, element: RefObject<HTMLDivElement | null>, look: (at: Place | undefined) => void) {
  const last = useRef<Place>(undefined);
  const [active, setActive] = useState(false);
  useEffect(() => {
    const target = element.current!;
    // React listens to the wheel passively, and could not keep the whole page from zooming.
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      const box = target.getBoundingClientRect();
      if (event.ctrlKey || event.metaKey) stage.zoom(Math.exp(-event.deltaY * 0.008), { x: event.clientX - box.left, y: event.clientY - box.top });
      else stage.pan(-event.deltaX, -event.deltaY);
    };
    target.addEventListener('wheel', onWheel, { passive: false });
    return () => target.removeEventListener('wheel', onWheel);
  }, [stage, element]);
  const isGround = (event: { target: EventTarget; currentTarget: EventTarget }) => event.target === event.currentTarget;
  return {
    active,
    handlers: {
      onPointerDown(event: PointerEvent) {
        if (!isGround(event) || event.button !== 0) return;
        event.currentTarget.setPointerCapture(event.pointerId);
        last.current = { x: event.clientX, y: event.clientY };
      },
      onPointerMove(event: PointerEvent) {
        const now = { x: event.clientX, y: event.clientY };
        if (last.current) {
          stage.pan(now.x - last.current.x, now.y - last.current.y);
          last.current = now;
          if (!active) setActive(true);
          return;
        }
        const box = event.currentTarget.getBoundingClientRect();
        look(isGround(event) && event.pointerType !== 'touch' ? { x: now.x - box.left, y: now.y - box.top } : undefined);
      },
      onPointerUp() {
        last.current = undefined;
        setActive(false);
      },
      onPointerLeave: () => look(undefined),
      onDoubleClick: (event: { target: EventTarget; currentTarget: EventTarget }) => isGround(event) && stage.fit(),
      onKeyDown(event: KeyboardEvent) {
        if (event.ctrlKey || event.metaKey || event.altKey) return;
        const act = KEYS[event.key];
        if (!act) return;
        event.preventDefault();
        act(stage);
      },
    },
  };
}
