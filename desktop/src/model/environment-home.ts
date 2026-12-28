import type { EnvironmentHome } from '@cauldron/api-client';

export type Binding = EnvironmentHome['bindings'][number];

/** The engine resolves ~/ against the user of the image, which may not be root. */
export function mountProblem(target: string, others: Binding[], source: string): string | undefined {
  if (!/^~?\//.test(target) || /\p{Cc}/u.test(target) || target.split('/').slice(1).some(part => !part || part === '.' || part === '..')) return 'Invalid mount path.';
  if (others.some(other => other.source !== source && other.target === target)) return 'Duplicate mount path.';
  return undefined;
}
