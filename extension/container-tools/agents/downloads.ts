// The installer keeps agent packages in a cache volume with no project.
import type { Volume } from '@cauldron/api-client';

const LABEL = 'cauldron.cache';
export const DOWNLOADS = { Name: 'cauldron-agent-downloads', Labels: { [LABEL]: '1' } };

export function isAgentDownloads({ Name, Labels }: Pick<Volume, 'Name' | 'Labels'>): boolean {
  return Name === DOWNLOADS.Name && Labels?.[LABEL] === '1' && !Labels['cauldron.project'];
}
