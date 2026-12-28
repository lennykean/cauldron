// A browser has room for a limited number of programs. Whoever reaches that hears it before, and what to do about it.

import type { ContainerSummary, Machine } from '@cauldron/api-client';
import { nameOf } from '@cauldron/shared';
import { listed } from './items.ts';
import { projectOf } from './projects.ts';

/** From here on, people should think about it. */
const NEARLY = 0.8;
/** It is over only here. Otherwise a line would come and go with each command. */
const OVER = 0.7;
/** A container that starts needs room for itself and for its first program. */
const FOR_A_CONTAINER = 2;

export interface Fullness {
  /** Nothing new can start. */
  isFull: boolean;
  /** Not because so much runs: the tab has lost its room. To stop something does not help. */
  isLost?: boolean;
  running: number;
  most: number;
  /** Projects and containers without one, those with the most programs first. */
  takers: { name: string; programs: number }[];
}

export function fullnessOf({ programs, processes }: Pick<Machine, 'programs' | 'processes'>, containers: readonly ContainerSummary[], before: boolean): Fullness | undefined {
  if (!programs) return undefined;
  if (programs.isLost) return { ...programs, isFull: true, takers: [] };
  if (programs.running < programs.most * (before ? OVER : NEARLY)) return undefined;
  const names = new Map(containers.map((container) => [container.Id, projectOf(container) ?? nameOf(container)]));
  const counts = new Map<string, number>();
  for (const { container } of processes) {
    const name = names.get(container);
    if (name) counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  const takers = [...counts].map(([name, programs]) => ({ name, programs })).sort((a, b) => b.programs - a.programs || a.name.localeCompare(b.name, 'en'));
  return { ...programs, isFull: programs.running + FOR_A_CONTAINER > programs.most, takers };
}

export function fullInShort({ isFull, isLost, takers }: Fullness): string {
  if (isLost) return 'This tab has no room for programs. Open Cauldron in a new one.';
  const most = listed(takers.slice(0, 2).map(({ name }) => name));
  const who = most && `, most in ${most}`;
  return isFull ? `No room for more programs${who}` : `Almost no room for programs${who}`;
}

export function fullWords({ running, most, isLost, takers }: Fullness): string {
  if (isLost) return 'The browser has not given back the room of a page that was in this tab before. So nothing new can start here. What runs goes on, and your files stay. In a new tab, everything starts again.';
  const list = takers.slice(0, 5).map(({ name, programs }) => `${name} ${programs}`);
  return `A browser has room for ${most} programs, where each container counts like one more, and ${running} are there. The most are in ${listed(list)}. When it is full, nothing new can start, until you stop a container that you do not need.`;
}
