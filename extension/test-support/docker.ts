// Direct access to the real Docker for tests: to prepare something, to check what really
// happened, and to change something behind the back of the proxy and the panel.

import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DockerClient, type ContainerDetails } from '@cauldron/api-client';
import { DockerConnection, LABEL, LABEL_FILTER } from '@cauldron/dev-proxy';

/** Small, and unlikely to be used by anything else on the PC. Tests leave it there. */
export const TEST_IMAGE = 'alpine:3.20.5';

export const docker = new DockerClient(new DockerConnection());

/** Every name that a test run uses starts with this. */
export const prefix = `cauldron-ext-test-${randomBytes(4).toString('hex')}-`;

export async function pullTestImage(): Promise<void> {
  try {
    await docker.images.inspect(TEST_IMAGE);
  } catch {
    for await (const _ of await docker.images.pull(TEST_IMAGE));
  }
}

/**
 * Prepares a test that pulls `image`. The image must not be on the PC, because the test removes
 * it afterwards. If a test run broke off, it can still be there. A note says that it was a test
 * that pulled it, and only then this removes it.
 */
export async function preparePull(image: string): Promise<{ finished: () => Promise<void> }> {
  const note = join(import.meta.dirname, '../.cache', `pulled-${image.replace(/\W/g, '-')}`);
  const isThere = await docker.images.inspect(image).then(() => true, () => false);
  if (isThere && !existsSync(note)) throw new Error(`${image} is already on this PC. The test needs to pull it, and must not remove an image that something else uses`);
  if (isThere) await docker.images.remove(image);
  await mkdir(join(note, '..'), { recursive: true });
  await writeFile(note, 'A test is going to pull this image, or has pulled it.');
  return { finished: () => rm(note) };
}

/** Creates and starts a container that runs a shell script. */
export async function runDirectly(name: string, script: string, options: { StopSignal?: string } = {}): Promise<string> {
  const { Id } = await docker.containers.create({ name: prefix + name, Image: TEST_IMAGE, Cmd: ['sh', '-c', script], Labels: { [LABEL]: 'true' }, ...options });
  await docker.containers.start(Id);
  return Id;
}

export async function inspectDirectly(id: string): Promise<ContainerDetails | undefined> {
  return docker.containers.inspect(id).catch(() => undefined);
}

/**
 * Removes what this test run created and nothing else: it must have the label, and its name
 * must start with the random prefix of this run.
 */
export async function cleanUp(): Promise<void> {
  const filters = { label: [LABEL_FILTER], name: [prefix] };
  for (const { Id, Names } of await docker.containers.list({ all: true, filters })) {
    if (Names?.some((name) => name.startsWith(`/${prefix}`))) await docker.containers.remove(Id, { force: true, volumes: true });
  }
  for (const { Id, Name } of await docker.networks.list({ filters })) if (Name.startsWith(prefix)) await docker.networks.remove(Id);
  for (const { Name } of await docker.volumes.list({ filters })) if (Name.startsWith(prefix)) await docker.volumes.remove(Name);
}

export { eventually, PATIENCE } from './wait.ts';

export async function collect<T>(stream: ReadableStream<T>): Promise<T[]> {
  const items: T[] = [];
  for await (const item of stream) items.push(item);
  return items;
}

export function text(chunks: { data: Uint8Array }[]): string {
  return Buffer.concat(chunks.map(({ data }) => data)).toString();
}
