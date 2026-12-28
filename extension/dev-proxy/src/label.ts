import type { Labels } from '@cauldron/api-client';

/** Everything the proxy creates gets this label, and it only shows what has it. */
export const LABEL = 'cauldron.dev';
export const LABEL_FILTER = `${LABEL}=true`;

export function hasLabel({ Labels }: { Labels?: Labels | null }): boolean {
  return Labels?.[LABEL] === 'true';
}

export function withLabel<T extends object>(options: T & { Labels?: Labels }): T & { Labels: Labels } {
  return { ...options, Labels: { ...options.Labels, [LABEL]: 'true' } };
}
