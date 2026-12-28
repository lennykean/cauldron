import { useEffect, useMemo, useRef } from 'react';
import { useHost } from '../../host/host.ts';
import { useLists, useMachine, useRecorder } from '../../model/engine.ts';
import { memory, percent, plural } from '../../model/format.ts';
import { useCell } from '../../model/use-cell.ts';
import { Button, IconButton } from '../../ui/button.tsx';
import { Empty } from '../../ui/empty.tsx';
import { NoEngine, WaitingForEngine } from '../no-engine.tsx';
import { Operations } from '../operations/operations.tsx';
import { useDrawing } from './easel.ts';
import { isAbleToDraw } from './renderer.ts';
import { graphOf, isAwake, visible, type MapGraph } from './graph.ts';
import { Labels } from './labels.tsx';
import { Legend } from './legend.tsx';
import styles from './map.module.css';
import { Stage } from './stage.ts';

/** What covers the picture: the title above, and the legend below. */
const EDGES = { top: 76, right: 28, bottom: 56, left: 28 };

/** A live view of the container network: everything that runs, and how it is connected. */
export function MapView() {
  const host = useHost();
  useEffect(() => host.title('Live Network'), [host]);
  return (
    <div className={styles.page}>
      <WhatRuns />
      <Operations />
    </div>
  );
}

function WhatRuns() {
  const host = useHost();
  const { status, error, known, containers, networks } = useLists();
  // Without the first line from the machine, everything would get another place right after it has appeared.
  const isMeasured = useMachine((picture) => picture !== undefined);
  const canMeasure = useCell(useRecorder().supported);
  const seen = useRef(new Set<string>()).current;
  const shown = useMemo(() => {
    for (const container of containers) if (isAwake(container)) seen.add(container.Id);
    return visible(containers, seen);
  }, [containers, seen]);
  const graph = useMemo(() => graphOf(shown, networks), [shown, networks]);
  if (status === 'failed') return <NoEngine error={error} />;
  if (!known.has('container') || !known.has('network') || (canMeasure && !isMeasured)) return <WaitingForEngine />;
  if (!shown.length) {
    return (
      <Empty
        title="Nothing running"
        actions={
          <Button look="solid" icon="start" onClick={() => host.do({ action: 'open', view: 'run', params: {} })}>
            Run…
          </Button>
        }
      />
    );
  }
  return <LiveNetwork graph={graph} hidden={containers.length - shown.length} />;
}

function LiveNetwork({ graph, hidden }: { graph: MapGraph; hidden: number }) {
  const recorder = useRecorder();
  const canvas = useRef<HTMLCanvasElement>(null);
  const { drawing: stage, problem, attempt, tryAgain } = useDrawing(canvas, (element) => new Stage(element, recorder, EDGES));
  useEffect(() => stage?.show(graph), [stage, graph]);

  if (problem) return <NoPicture problem={problem} onAgain={isAbleToDraw() ? tryAgain : undefined} />;
  return (
    <div className={styles.view}>
      <canvas key={attempt} ref={canvas} className={styles.canvas} aria-hidden />
      {stage && <Labels stage={stage} graph={graph} />}
      <header className={styles.header}>
        <h1>Live Network</h1>
        <Numbers count={graph.containers.length} hidden={hidden} />
      </header>
      {stage && <Controls stage={stage} />}
      <Legend />
    </div>
  );
}

function Numbers({ count, hidden }: { count: number; hidden: number }) {
  const picture = useCell(useRecorder().calm);
  return (
    <p className={styles.numbers}>
      <span>{plural(count, 'container')}</span>
      {picture && (
        <>
          <span data-tip={`${plural(picture.machine.cpus, 'CPU')} are ${percent(picture.machine.cpus)}`}>{percent(picture.cpu)} CPU</span>
          <span data-tip={`Of ${memory(picture.machine.memory.total)}`}>{memory(picture.machine.memory.used)} memory</span>
        </>
      )}
      {hidden > 0 && <span>{hidden} stopped</span>}
    </p>
  );
}

function Controls({ stage }: { stage: Stage }) {
  const isMoved = useCell(stage.isMoved);
  return (
    <div className={styles.controls} role="toolbar" aria-label="Zoom">
      {isMoved && <IconButton icon="fit" label="Show All" onClick={() => stage.fit()} />}
      <IconButton icon="minus" label="Zoom Out" onClick={() => stage.zoom(1 / 1.4)} />
      <IconButton icon="plus" label="Zoom In" onClick={() => stage.zoom(1.4)} />
    </div>
  );
}

function NoPicture({ problem, onAgain }: { problem: string; onAgain: (() => void) | undefined }) {
  const host = useHost();
  return (
    <Empty
      title="No graphics card"
      actions={
        <>
          {onAgain && (
            <Button look="solid" onClick={onAgain}>
              Try Again
            </Button>
          )}
          <Button look="outlined" onClick={() => host.do({ action: 'open', view: 'containers', params: {} })}>
            Show Containers
          </Button>
        </>
      }
    >
      <p>{problem}</p>
    </Empty>
  );
}
