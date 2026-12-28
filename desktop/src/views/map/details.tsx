// What shows up while somebody points at a container or at a thread.

import { useCallback, useRef } from 'react';
import { useRecorder } from '../../model/engine.ts';
import { bytes, memory, percent, plural } from '../../model/format.ts';
import { fromMachine } from '../../model/processes.ts';
import { statusWords } from '../../model/status.ts';
import { useCell } from '../../model/use-cell.ts';
import { Flames } from '../../ui/flames.tsx';
import { heatColor, heatOf } from '../../ui/heat.ts';
import { StatusMark } from '../../ui/status.tsx';
import type { MapContainer, MapGraph } from './graph.ts';
import { useFrames } from './labels.tsx';
import type { Place } from './layout.ts';
import styles from './details.module.css';
import type { Stage } from './stage.ts';
import type { Bundle } from './threads.ts';

const MOST_PROCESSES = 6;
/** Between the card and what it is about, and to the edge of the window. */
const GAP = 16;
const EDGE = 8;

export function ContainerCard({ stage, container, graph }: { stage: Stage; container: MapContainer; graph: MapGraph }) {
  const recorder = useRecorder();
  const picture = useCell(recorder.calm);
  const card = useRef<HTMLDivElement>(null);
  const { id, name, image, status } = container;
  useFrames(stage, () => {
    const pot = stage.scene.pots.get(id);
    if (!pot) return;
    const { x, y } = stage.camera.toScreen(pot);
    beside(card.current!, { x, y }, pot.radius * stage.camera.zoom + GAP);
  });
  const load = picture?.containers.get(id);
  // Those that do the same come in the order of their memory.
  const processes = picture ? fromMachine(picture, id).sort((a, b) => Math.round((b.cpu! - a.cpu!) * 200) || b.memory! - a.memory!) : [];
  const more = processes.length - MOST_PROCESSES;
  const series = useCallback(() => [recorder.seriesOf(id)?.cpu], [recorder, id]);
  const names = graph.networks.filter(({ members }) => members.includes(id)).map(({ label }) => label);
  return (
    <div ref={card} className={styles.card} role="tooltip">
      <header>
        <b>{name}</b>
        <span>
          <StatusMark status={status} size={9} />
          {statusWords[status]}
        </span>
      </header>
      <p>{image}</p>
      {load && (
        <div className={styles.load}>
          <Flames recorder={recorder} series={series} width={96} height={20} />
          <span>
            {percent(load.cpu)} <small>CPU</small>
          </span>
          <span>
            {memory(load.memory)} <small>memory</small>
          </span>
        </div>
      )}
      {processes.length > 0 && (
        <table>
          <tbody>
            {processes.slice(0, more === 1 ? MOST_PROCESSES + 1 : MOST_PROCESSES).map(({ key, command, cpu, memory: used }) => (
              <tr key={key}>
                <td>
                  <i style={{ background: heatColor(heatOf(cpu!)) }} />
                  {command}
                </td>
                <td>{percent(cpu!)}</td>
                <td>{memory(used!)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {more > 1 && <p>and {plural(more, 'more process', 'more processes')}</p>}
      {names.length > 1 && <p>In {names.join(' and ')}</p>}
    </div>
  );
}

export function ThreadCard({ stage, graph, bundle: { link, open, threads }, at }: { stage: Stage; graph: MapGraph; bundle: Bundle; at: Place }) {
  // Only so that the numbers are new.
  useCell(useRecorder().calm);
  const card = useRef<HTMLDivElement>(null);
  useFrames(stage, () => beside(card.current!, at, GAP));
  const nameOf = (id: string) => graph.containers.find((container) => container.id === id)?.label ?? stage.scene.spots.get(id)?.label ?? id;
  const isPublished = link.client.startsWith('port/');
  const { sent, received } = stage.scene.speedOf(link.id);
  const isKept = open === 0 && threads.some((thread) => thread);
  return (
    <div ref={card} className={styles.card} role="tooltip">
      <header>
        <b>
          {isPublished ? `localhost:${nameOf(link.client)}` : nameOf(link.client)} <i className={styles.arrow} aria-label="to" /> {nameOf(link.server)}
        </b>
      </header>
      <p>{isKept ? 'Connection closed' : plural(open, 'connection')}</p>
      <dl>
        <dt>
          <i className={styles.request} />
          Sent
        </dt>
        <dd>{bytes(Math.round(sent))}/s</dd>
        <dt>
          <i className={styles.reply} />
          Received
        </dt>
        <dd>{bytes(Math.round(received))}/s</dd>
      </dl>
    </div>
  );
}

/** To the right if there is room, and else to the left. It always stays inside of the view. */
function beside(card: HTMLElement, { x, y }: Place, distance: number): void {
  const { offsetWidth: width, offsetHeight: height, offsetParent } = card;
  const [mostX, mostY] = [offsetParent!.clientWidth - width - EDGE, offsetParent!.clientHeight - height - EDGE];
  const left = x + distance <= mostX || x - distance - width < EDGE ? Math.min(x + distance, mostX) : x - distance - width;
  card.style.transform = `translate(${Math.round(Math.max(EDGE, left))}px, ${Math.round(Math.max(EDGE, Math.min(y - height / 2, mostY)))}px)`;
}
