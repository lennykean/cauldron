// The mark of the containers that somebody works in. It is the same in all lists, and says so in words. It comes from the
// labels of the container, and never from its name.

import type { ContainerSummary } from '@cauldron/api-client';

export interface Mark {
  kind: 'environment' | 'terminal';
  words: string;
  /** What it means, for whoever points to it. */
  about: string;
}

export const DEV_ENVIRONMENT: Mark = { kind: 'environment', words: 'dev environment', about: 'Editor and terminals run here' };
const TERMINAL: Mark = { kind: 'terminal', words: 'terminal', about: 'Cauldron’s terminal runs here' };

export function markOf({ Labels }: Pick<ContainerSummary, 'Labels'>): Mark | undefined {
  if (Labels?.['cauldron.environment'] !== undefined) return DEV_ENVIRONMENT;
  return Labels?.['cauldron.terminal'] !== undefined ? TERMINAL : undefined;
}
