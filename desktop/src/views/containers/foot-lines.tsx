// The one line below the list about what everybody should know now. Only the most urgent one is there: with a terminal
// below the list, there is only room for a few containers.

import type { ContainerDetails, ContainerSummary } from '@cauldron/api-client';
import { useRef } from 'react';
import { offSinceClosing, type Read } from '../../model/after-closing.ts';
import { useMachine, useRuns } from '../../model/engine.ts';
import { fullnessOf, type Fullness } from '../../model/fullness.ts';
import type { Memory } from '../../model/use-memory.ts';
import { ClosingLine } from './closing-line.tsx';
import { FullLine } from './full-line.tsx';
import { OffLine } from './off-line.tsx';

export interface PutAway {
  closing: Read;
  /** The IDs of containers that are off, and somebody knows it. */
  off: string[];
}

interface FootLinesProps {
  containers: readonly ContainerSummary[];
  details: ReadonlyMap<string, ContainerDetails>;
  memory: Memory<PutAway>;
  /** Puts those first in the list that have the most programs. */
  onSort(): void;
}

export function FootLines({ containers, details, memory: [{ closing, off: known = [] }, remember], onSort }: FootLinesProps) {
  const fullness = useFullness(containers);
  const runs = useRuns();
  if (fullness) return <FullLine fullness={fullness} onShow={onSort} />;
  const off = offSinceClosing(containers, details, runs?.comingBack ?? []);
  if (off.some(({ Id }) => !known.includes(Id))) return <OffLine off={off} onRead={() => remember({ off: off.map(({ Id }) => Id) })} />;
  return <ClosingLine containers={containers} details={details} read={closing} onRead={(closing) => remember({ closing })} />;
}

function useFullness(containers: readonly ContainerSummary[]): Fullness | undefined {
  const before = useRef(false);
  // As text, because a new object each second would draw everything again.
  const text = useMachine((picture) => {
    const fullness = picture && fullnessOf(picture.machine, containers, before.current);
    return fullness && JSON.stringify(fullness);
  });
  before.current = text !== undefined;
  return text === undefined ? undefined : (JSON.parse(text) as Fullness);
}
