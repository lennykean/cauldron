// The same helpers as in extension/test-support/docker.ts, but for the engine. They run in Node and
// in Chrome.

import { randomBytes } from 'node:crypto';
import { connect, disconnect } from '#connect';
import { DockerClient, MessageConnection, messagePortChannel } from '../../../extension/api-client/src/index.ts';
import type { Cauldron } from '../../web/cauldron.ts';

export { disconnect };

export const TEST_IMAGE = 'alpine:3.20.5';

export const docker = new DockerClient(connect());

export const connectTo = async (cauldron: Cauldron): Promise<DockerClient> => new DockerClient(new MessageConnection(messagePortChannel((await cauldron.connect()).port)));

/** Every name that a test run uses starts with this. */
export const prefix = `cauldron-ext-test-${randomBytes(4).toString('hex')}-`;

export async function pullTestImage(): Promise<void> {
  try {
    await docker.images.inspect(TEST_IMAGE);
  } catch {
    for await (const _ of await docker.images.pull(TEST_IMAGE));
  }
}

/** Prepares a test that pulls `image`. In the engine, nobody else uses it. */
export async function preparePull(image: string): Promise<{ finished: () => Promise<void> }> {
  const isThere = await docker.images.inspect(image).then(() => true, () => false);
  if (isThere) await docker.images.remove(image);
  return { finished: async () => {} };
}

/** Removes what this test run created. The tests do this at the very end. */
export async function cleanUp(): Promise<void> {
  const filters = { label: ['cauldron.dev=true'], name: [prefix] };
  for (const { Id } of await docker.containers.list({ all: true, filters })) await docker.containers.remove(Id, { force: true, volumes: true });
  for (const { Id } of await docker.networks.list({ filters })) await docker.networks.remove(Id);
  for (const { Name } of await docker.volumes.list({ filters })) await docker.volumes.remove(Name);
  await disconnect();
}

/** Waits until `check` returns something, and fails with a useful message if it never does. */
export async function eventually<T>(what: string, check: () => Promise<T | undefined | false> | T | undefined | false, timeout = 10_000): Promise<T> {
  const end = Date.now() + timeout;
  for (;;) {
    const result = await check();
    if (result) return result;
    if (Date.now() > end) throw new Error(`Timed out while waiting for: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

export async function collect<T>(stream: ReadableStream<T>): Promise<T[]> {
  const items: T[] = [];
  for await (const item of stream) items.push(item);
  return items;
}

export function text(chunks: { data: Uint8Array }[]): string {
  return Buffer.concat(chunks.map(({ data }) => data)).toString();
}
