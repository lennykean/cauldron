// A project that is about to be there: somebody has pressed Enter, and its files are on their way. After that, the
// page of the project says everything.

import type { CreateEnvironmentOptions, EnvironmentEvent, EnvironmentSource, EnvironmentStep } from '@cauldron/api-client';
import { placeOf } from './project-page.ts';

export interface Attempt {
  options: Omit<CreateEnvironmentOptions, 'login'>;
  /** As soon as wci has given it a name. */
  project?: string;
  /** `Cloning github.com/acme/shop` */
  text: string;
  /** From 0 to 1, if somebody knows. */
  part?: number;
  hasFiles: boolean;
  /** `files` are all that cannot be read. Somebody has to say whether to go on without them. */
  failure?: { text: string; reason?: EnvironmentStep['reason']; files?: string[] };
}

export const beginAttempt = (options: Attempt['options']): Attempt => ({ options, text: wordsFor(options.from), hasFiles: false });

/** Until wci says it itself. */
function wordsFor(from: EnvironmentSource): string {
  if ('git' in from) return `Cloning ${placeOf(from.git)}`;
  return 'folder' in from ? `Copying ${from.folder}` : 'Creating environment';
}

/** The attempt after this event. The one before stays as it was. */
export function attemptAfter(attempt: Attempt, event: EnvironmentEvent): Attempt {
  switch (event.type) {
    case 'operation':
      return { ...attempt, project: event.project };
    case 'step':
      return stepAfter(attempt, event);
    case 'containers': {
      if (!isImage(attempt)) return { ...attempt, hasFiles: true };
      const { current, total } = event.containers.find(({ isEnvironment }) => isEnvironment) ?? {};
      return total && !attempt.hasFiles ? { ...attempt, part: (current ?? 0) / total } : attempt;
    }
    case 'end':
      if (event.code === 0 || attempt.hasFiles) return { ...attempt, hasFiles: true };
      return { ...attempt, failure: attempt.failure ?? { text: event.error ?? `The environment could not be created (code ${event.code}).` } };
    default:
      return attempt;
  }
}

/** Its folder is only known when it is here, so there are no files before that. And there can be no such image. */
const isImage = ({ options: { from } }: Attempt): boolean => 'image' in from;

function stepAfter(attempt: Attempt, { step, status, text, current = 0, total, reason }: EnvironmentStep): Attempt {
  if (step === 'image' && isImage(attempt) && !attempt.hasFiles) return status === 'error' ? { ...attempt, failure: { text, reason } } : { ...attempt, text };
  if (step !== 'files') return { ...attempt, hasFiles: true };
  if (status === 'error') return { ...attempt, failure: { text, reason } };
  return { ...attempt, text, part: total ? current / total : undefined, hasFiles: status === 'done' };
}

/**
 * A clone can open as soon as the server accepts it. While this page sends a folder, only it
 * knows if a local file can still be read. Keep its progress and any failure here until it finishes.
 */
export function canOpen({ options: { from }, project, part, hasFiles, failure }: Attempt, sendingFolder = false): boolean {
  if (!project || failure) return false;
  if (hasFiles) return true;
  if ('folder' in from) return !sendingFolder;
  return 'git' in from ? !!part : !('image' in from);
}
