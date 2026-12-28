// Runs the cases with an engine that has the real machine. In Node, run.ts calls it, and in Chrome the
// page does.

import { DockerClient, MessageConnection, messagePortChannel } from '../../../extension/api-client/src/index.ts';
import { Cauldron } from '../../web/cauldron.ts';
import { cases, type Page } from './cases.ts';

export interface Outcome {
  name: string;
  milliseconds: number;
  error?: string;
}

const PATIENCE = 60_000;

export async function play(options: { folder: string; base?: string }, chosen = ''): Promise<Outcome[]> {
  let cauldron: Cauldron;
  let docker: DockerClient;
  let page: Page;
  const open = async () => {
    cauldron = Cauldron.open({
      ...options,
      parts: 'machine',
      onOpenPorts: (ports) => (page.published = ports.map(({ hostPort }) => hostPort)),
      onRefused: (refusal) => page.refusals.push(refusal),
    });
    const connection = new MessageConnection(messagePortChannel((await cauldron.connect()).port));
    page = { cauldron, connection, published: [], refusals: [] };
    docker = new DockerClient(connection);
    await docker.ping();
    return docker;
  };
  const restart = async ({ sync = false } = {}) => {
    if (sync) await cauldron.sync();
    cauldron.stop();
    return open();
  };
  const outcomes = [await measure('starts', async () => void (await open()))];
  // Without its image, no other case can work.
  const wanted = cases.filter(({ name }, index) => index === 0 || name.includes(chosen));
  for (const { name, run } of wanted) {
    if (outcomes.at(0)?.error || outcomes.at(1)?.error) break;
    outcomes.push(await measure(name, () => run(docker, restart, page)));
  }
  cauldron!.stop();
  return outcomes;
}

async function measure(name: string, action: () => Promise<void>): Promise<Outcome> {
  const start = performance.now();
  let timer;
  const tooLong = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`It takes more than ${PATIENCE / 1000} s`)), PATIENCE);
  });
  let error: string | undefined;
  try {
    await Promise.race([action(), tooLong]);
  } catch (problem) {
    error = (problem as Error).stack ?? String(problem);
  }
  clearTimeout(timer);
  return { name, milliseconds: performance.now() - start, error };
}
