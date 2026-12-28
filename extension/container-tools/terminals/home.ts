// The home folder of Cauldron's own terminal is that of the host. It was a volume of its own before, and what is in
// there comes along.

import type { CauldronClient, DockerClient } from '@cauldron/api-client';

const BEFORE = 'cauldron-home';
const HOME = '/root';

interface Clients {
  docker: DockerClient;
  cauldron: CauldronClient;
}

let brought: Promise<string[]> | undefined;

/** Returns the paths of files that were in both with different contents. They have a new name now. Works once. */
export const bringHome = (clients: Clients): Promise<string[]> => (brought ??= bring(clients));

async function bring({ docker, cauldron }: Clients): Promise<string[]> {
  const volumes = await docker.volumes.list();
  if (!volumes.some(({ Name }) => Name === BEFORE)) return [];
  const merge = () => cauldron.files.merge({ volume: BEFORE }, '/', { host: true }, HOME, 'from-terminal');
  const { beside } = await merge();
  // Only what is certainly there twice goes. The engine refuses it while a container has the volume. Then the next
  // start finds nothing to copy, and tries again.
  if ((await merge()).copied === 0) await docker.volumes.remove(BEFORE).catch(() => {});
  return beside;
}
