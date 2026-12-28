// What happens to containers when somebody closes Cauldron. Nobody can see that, so the page has to say it.

import type { ContainerDetails, ContainerSummary } from '@cauldron/api-client';
import { nameOf } from '@cauldron/shared';
import { isManaged } from './network.ts';

/** Whoever has read it can put the line away. It comes back once, when a container stays off for the first time. */
export type Read = 'usual' | 'exceptions';
export const isNews = (read: Read | undefined, off: readonly ContainerSummary[]): boolean => read === undefined || (read === 'usual' && off.length > 0);

/** Those that stay off the next time, as with Docker after a restart of the PC. Projects, and what somebody has started here, come back. */
export function stayingOff(containers: readonly ContainerSummary[], details: ReadonlyMap<string, ContainerDetails>, comingBack: readonly string[]): ContainerSummary[] {
  return containers.filter(({ Id, State, Labels }) => {
    if (State !== 'running' || comingBack.includes(Id)) return false;
    return staysOff({ Id, Labels }, details);
  });
}

function staysOff({ Id, Labels }: Pick<ContainerSummary, 'Id' | 'Labels'>, details: ReadonlyMap<string, ContainerDetails>): boolean {
  // Our own, such as the terminal, and everything in a project.
  if (isManaged({ Labels })) return false;
  const known = details.get(Id);
  return !!known && /^(no)?$/.test(known.HostConfig.RestartPolicy?.Name ?? '');
}

/** Those that ran when Cauldron closed, and did not start again for the reason above. */
export const offSinceClosing = (containers: readonly ContainerSummary[], details: ReadonlyMap<string, ContainerDetails>, comingBack: readonly string[]): ContainerSummary[] =>
  containers.filter((container) => container.State === 'exited' && container.EndedBy === 'engine' && !container.Doing && !comingBack.includes(container.Id) && staysOff(container, details));

export const offInShort = (off: readonly ContainerSummary[]): string => `${namesOf(off)} didn’t restart`;
export const offWords = (off: readonly ContainerSummary[]): string =>
  `${offInShort(off)} when Cauldron opened again: no restart policy, as with docker run without --restart. The data is still there.`;

/** More names would make the sentence longer than the page. */
const MOST = 2;

const namesOf = (off: readonly ContainerSummary[]): string => {
  const names = off.map(nameOf);
  const shown = names.length > MOST ? [...names.slice(0, MOST), `${names.length - MOST} more`] : names;
  return shown.length > 1 ? `${shown.slice(0, -1).join(', ')} and ${shown.at(-1)}` : shown[0]!;
};

/** The extension outlives the editor tab. A restart policy alone cannot predict what Resume will restore. */
export function afterClosing(home: string | null, off: readonly ContainerSummary[], browser: string) {
  const background = home === null;
  const session = background ? 'Background session' : 'Tab session';
  const limit = background ? `Until ${browser === 'The browser' ? 'the browser' : browser} exits` : 'Until the engine tab closes';
  const status = (names: string) => `${names} · No restart policy`;
  const text = off.length ? status(namesOf(off)) : session;
  const others = off.slice(MOST).map(nameOf);
  return {
    text,
    whole: others.length ? `Other containers · ${others.join(', ')} · ${limit}` : limit,
    clipped: `${others.length ? status(off.map(nameOf).join(', ')) : text} · ${limit}`,
  };
}
