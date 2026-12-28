// Work affected by Stop, Restart and Remove. Volume choices are handled in removal.ts.

import type { ContainerSummary } from '@cauldron/api-client';
import { nameOf } from './format.ts';
import type { Inside } from './inside.ts';
import { markOf } from './mark.ts';

/** What a window works in: a project, or another container. */
export interface WorkPlace {
  name: string;
  isEnvironment: boolean;
  /** A plain container keeps its ID across renames. Older callers only supply a name. */
  container?: string;
}

/** In all windows that work in the same place. */
export interface Unsaved {
  windows: number;
  /** So many of them do not answer. Nobody knows what is in these. */
  silent: number;
  /** The paths, or the names of those that have none yet. */
  files: string[];
}

export interface Ending {
  act: 'stop' | 'restart' | 'remove';
  /** Of the container, or of the project if all of it stops. */
  name: string;
  /** What is in the containers that stop. */
  inside: Inside[];
  /** Where the windows work that close with it. Nothing if the container is not one to work in. */
  place?: WorkPlace;
  unsaved: Unsaved;
  /** Cauldron's own terminal goes away when it stops. */
  isTerminal?: boolean;
}

export interface EndingLine {
  title: string;
  parts: { icon?: 'agent' | 'terminal' | 'file'; strong?: string; text?: string }[];
}

export const NOTHING_UNSAVED: Unsaved = { windows: 0, silent: 0, files: [] };

/** What the question has to know about a container, besides what is inside. */
export function aroundOf(container: ContainerSummary): Pick<Ending, 'name' | 'place' | 'isTerminal'> {
  const name = nameOf(container);
  if (markOf(container)?.kind === 'terminal') return { name, isTerminal: true };
  const project = container.Labels?.['cauldron.environment'];
  return { name, place: project === undefined ? { name, isEnvironment: false, container: container.Id } : { name: project, isEnvironment: true } };
}

/** Remove deletes the writable layer. Restart keeps unsaved tabs open. */
export const losesSomething = ({ act, inside, unsaved }: Ending): boolean => act === 'remove' || inside.length > 0 || (act !== 'restart' && (unsaved.files.length > 0 || unsaved.silent > 0));

const verbOf = ({ act }: Ending): string => ({ stop: 'Stop', restart: 'Restart', remove: 'Remove' })[act];

export const titleOf = (ending: Ending): string => `${verbOf(ending)} ${ending.name}`;

/** The files that a window calls by their whole path. */
const shorter = (path: string): string => path.replace(/^\/workspaces\/[^/]+\//, '');

/** Only the lines that have something to say. */
export function linesOf(ending: Ending): EndingLine[] {
  const { act, inside, unsaved, isTerminal } = ending;
  const isRestart = act === 'restart';
  const lines: EndingLine[] = [
    { title: 'Running', parts: inside.map(({ kind, what, doing }) => ({ icon: kind === 'agent' ? 'agent' : 'terminal', strong: what, text: doing })) },
    {
      title: 'Unsaved',
      parts: isRestart
        ? []
        : [
            ...unsaved.files.map((path) => ({ icon: 'file' as const, strong: shorter(path) })),
            ...(unsaved.silent > 0 ? [{ text: `${unsaved.silent === 1 ? 'one window' : `${unsaved.silent} windows`} not responding` }] : []),
          ],
    },
    // Everything else that stops is still there after the next start.
    { title: 'Lost', parts: isTerminal && act === 'stop' ? [{ text: 'what was installed in the terminal' }] : [] },
  ];
  return lines.filter(({ parts }) => parts.length > 0);
}

/** The first one is what most people want. `saves` first, and does nothing if that fails. */
export function answersOf(ending: Ending): { text: string; saves: boolean }[] {
  const verb = verbOf(ending);
  const { act, unsaved } = ending;
  if (act === 'restart' || (unsaved.files.length === 0 && unsaved.silent === 0)) return [{ text: verb, saves: false }];
  return [
    { text: `Save and ${verb}`, saves: true },
    { text: `${verb} Without Saving`, saves: false },
  ];
}

/** For a question that has a sentence and no lines. Undefined if nothing ends. */
export const wordsForInside = (inside: readonly Inside[]): string | undefined => (inside.length > 0 ? `${and(inside.map(({ what, doing }) => (doing ? `${what} (${doing})` : what)))}.` : undefined);

const and = (names: readonly string[]): string => (names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`);

/** What a question has to say about a save that has not worked. */
export const notSaved = ({ files, silent }: Unsaved): string =>
  [files.length > 0 ? `${and(files.map(shorter))} ${files.length === 1 ? 'was' : 'were'} not saved` : '', silent > 0 ? `${silent === 1 ? 'one window does' : `${silent} windows do`} not respond` : ''].filter(Boolean).join(', and ');
