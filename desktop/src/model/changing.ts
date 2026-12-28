// Other variables and ports for a container that exists: who can get them, and why somebody cannot.

import type { Changed, ContainerDetails, ContainerSummary } from '@cauldron/api-client';
import { projectOf } from './projects.ts';

/** A project has a file that says what it gets. */
export const isChangeable = (container: ContainerSummary): boolean => !projectOf(container) && container.Labels?.['cauldron.environment'] === undefined;

/** Why not now, or nothing if it can. The engine refuses the same. */
export function whyNotChange({ State }: Pick<ContainerSummary, 'State'>, details: Pick<ContainerDetails, 'HostConfig'> | undefined): string | false {
  if (State === 'removing') return 'Being removed';
  return !!details?.HostConfig.AutoRemove && 'Removed when stopped';
}

/** It has been started with its new values, and does not run. */
export const wantsBack = ({ Changed, State, EndedBy, Doing }: Pick<ContainerSummary, 'Changed' | 'State' | 'EndedBy' | 'Doing'>): boolean =>
  !!Changed && !Doing && (State === 'restarting' || (State === 'exited' && EndedBy !== 'user'));

/** Says what may be the reason: what the error names, or else everything, if that is short. */
export function changedWords({ Env, Ports }: Changed, error = ''): string {
  const words = new Set(error.split(/\W+/));
  const all = [...Env.map((name) => ({ name, words: name })), ...Ports.map((port) => ({ name: port, words: `port ${port}` }))];
  const named = all.filter(({ name }) => words.has(name));
  const told = named.length > 0 ? named : all;
  return told.length === 0 || told.length > 2 ? 'variables or ports' : told.map(({ words }) => words).join(' and ');
}
