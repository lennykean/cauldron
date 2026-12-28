// How busy the machine was. The moments know it as far back as they go, and since the last one it
// comes from what the page has seen itself.

import type { Moment } from '@cauldron/api-client';
import type { Series } from '../../model/series.ts';

/** The CPUs in use between two times, or undefined if nobody knows. */
export type Busy = (from: number, to: number) => number | undefined;

export function busyOf(moments: readonly Moment[], seen?: Pick<Series, 'read'>): Busy {
  // The machine has gone one way at a time, so a moment tells about the time since the one before it,
  // whatever branch that is on.
  const ran = moments.filter(({ cause }) => cause !== 'file');
  const spans = ran.slice(1).map(({ time, cpu }, i) => ({ from: ran[i]!.time, to: time, cpus: cpu / Math.max(1, time - ran[i]!.time) }));
  const last = ran.at(-1)?.time ?? -Infinity;
  return (from, to) => {
    let [sum, known] = [0, 0];
    for (let i = firstAfter(spans, from); i < spans.length && spans[i]!.from < to; i++) {
      const span = spans[i]!;
      const share = Math.min(to, span.to) - Math.max(from, span.from);
      sum += span.cpus * share;
      known += share;
    }
    const recent = to > last ? seen?.read(Math.max(from, last), to) : undefined;
    if (recent) {
      const share = to - Math.max(from, last);
      sum += recent.mean * share;
      known += share;
    }
    return known > 0 ? sum / known : undefined;
  };
}

/** The first one that ends after this time. */
function firstAfter(spans: readonly { to: number }[], time: number): number {
  let [low, high] = [0, spans.length];
  while (low < high) {
    const middle = (low + high) >> 1;
    if (spans[middle]!.to > time) high = middle;
    else low = middle + 1;
  }
  return low;
}
