import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { CauldronClient, DockerClient, type CreateContainerOptions } from '@cauldron/api-client';
import type { StandInOptions } from './machine.ts';
import { startStandIn, type StandIn } from './start.ts';

export interface Kit extends StandIn {
  docker: DockerClient;
  cauldron: CauldronClient;
}

/** Everything ends with the test. */
export async function startKit(test: TestContext, options: StandInOptions = {}): Promise<Kit> {
  const folder = await mkdtemp(join(tmpdir(), 'cauldron-stand-in-'));
  const standIn = await startStandIn({ folder, ...options });
  test.after(async () => {
    standIn.stop();
    await rm(folder, { recursive: true, force: true });
  });
  const { connection } = standIn;
  return { ...standIn, docker: new DockerClient(connection), cauldron: new CauldronClient(connection) };
}

/** Runs a command to its end. */
export async function execute({ docker }: Kit, container: string, args: string[], { input, ...options }: { input?: string; User?: string; WorkingDir?: string } = {}): Promise<{ stdout: string; stderr: string; code: number | null }> {
  const { Id } = await docker.exec.create(container, { Cmd: args, AttachStdin: input !== undefined, AttachStdout: true, AttachStderr: true, ...options });
  const session = await docker.exec.start(Id);
  if (input !== undefined) {
    const writer = session.input.getWriter();
    await writer.write(new TextEncoder().encode(input));
    await writer.close();
  }
  const text = { stdout: '', stderr: '' };
  for await (const { stream, data } of session.output) text[stream] += new TextDecoder().decode(data);
  const ended = await until(async () => {
    const state = await docker.exec.inspect(Id);
    return !state.Running && state;
  });
  return { ...text, code: ended.ExitCode };
}

export const run = async ({ docker }: Kit, name: string, Image: string, options: Omit<CreateContainerOptions, 'Image'> = {}) => {
  const { Id } = await docker.containers.create({ name, Image, ...options });
  await docker.containers.start(Id);
  return Id;
};

export async function readText(stream: AsyncIterable<{ data: Uint8Array }>): Promise<string> {
  let text = '';
  const decoder = new TextDecoder();
  for await (const { data } of stream) text += decoder.decode(data, { stream: true });
  return text;
}

/** Tries until it is true. */
export async function until<T>(question: () => T | Promise<T>, patience = 10_000): Promise<Exclude<T, false | null | undefined>> {
  for (const end = Date.now() + patience; ; await new Promise((resolve) => setTimeout(resolve, 20))) {
    const answer = await question();
    if (answer) return answer as Exclude<T, false | null | undefined>;
    if (Date.now() > end) throw new Error('It did not happen in time');
  }
}
