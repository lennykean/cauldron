// What Git says about the files of a project. It looks into the volume, so this also works when nothing runs.

import type { Engine } from './engine.ts';

const IMAGE = 'alpine/git';
const HELPER = 'cauldron.environment.helper';

/** Runs a script for a shell in the folder, and returns what it prints. Nothing can change there. */
export async function askGitIn({ docker }: Engine, volume: string, folder: string, script: string, signal?: AbortSignal): Promise<string> {
  const { Id } = await docker.containers.create({
    Image: IMAGE,
    Entrypoint: ['sh', '-c', `cd "/project$1" && git() { command git -c safe.directory='*' "$@"; } && { ${script}; }`, 'sh', folder],
    Labels: { [HELPER]: '' },
    HostConfig: { Binds: [`${volume}:/project:ro`], NetworkMode: 'none' },
  });
  try {
    // Only from here on, because without its ID nobody could remove it again.
    signal?.throwIfAborted();
    await docker.containers.start(Id, { signal });
    const { StatusCode } = await docker.containers.wait(Id, { signal });
    if (StatusCode !== 0) throw new Error('Git has not answered');
    const decoder = new TextDecoder();
    let output = '';
    for await (const { data } of await docker.containers.logs(Id, { stderr: false, signal })) output += decoder.decode(data, { stream: true });
    return output;
  } finally {
    // The image wants a volume for `/git`, and nobody else would remove that one.
    await docker.containers.remove(Id, { force: true, volumes: true }).catch(() => {});
  }
}
