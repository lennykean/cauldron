// What the stories do with the engine of the page behind the back of the person who uses it.
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import type { Page } from '../../editor/node_modules/puppeteer-core/lib/types.js';
import {
  CauldronClient, ConnectionError, DockerClient, MessageConnection, messagePortChannel, type Connection, type CreateContainerOptions, type EnvironmentEvent, type ProjectEvent,
} from '../../extension/api-client/src/index.ts';
import { portOf } from './engine.ts';

export interface Engine {
  connection: Connection;
  docker: DockerClient;
  cauldron: CauldronClient;
}

/** With `canAnswer`, it can also change the logins, as the person does. */
export async function engineOf(page: Page, canAnswer = false): Promise<Engine> {
  const connection = new MessageConnection(messagePortChannel(await portOf(page, canAnswer)));
  return { connection, docker: new DockerClient(connection), cauldron: new CauldronClient(connection) };
}

/** A crash says why in its first lines, and most other programs in their last ones. */
const endsOf = (text: string): string => (text.length > 3000 ? `${text.slice(0, 1500)}\n...\n${text.slice(-1500)}` : text);

/** Runs a command in a container, and returns what it prints. Fails unless it ends with exit code 0. */
export async function run(engine: Engine, container: string, command: string, user?: string): Promise<string> {
  const program = await startExec(engine, container, command, user);
  let code: number | null;
  try {
    code = await program.ended;
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`"${command}" lost its exit status (${reason}):\n${endsOf(program.output)}`, { cause: error });
  }
  if (code !== 0) throw new Error(`"${command}" ended with ${code ?? 'no exit code'}:\n${endsOf(program.output)}`);
  return program.output;
}

export interface Program {
  /** Everything that it has printed until now. */
  output: string;
  /** Its exit code. */
  ended: Promise<number | null>;
}

/** Ignores only the error of a story's engine port closing with its page; real errors stay loud. */
export function ignoreClosed(error: unknown): void {
  if (!(error instanceof ConnectionError)) throw error;
}

async function startExec({ docker }: Engine, container: string, command: string, user?: string): Promise<Program> {
  const { Id } = await docker.exec.create(container, { Cmd: ['sh', '-c', command], User: user, AttachStdout: true, AttachStderr: true });
  const { output } = await docker.exec.start(Id);
  const decoder = new TextDecoder();
  const program: Program = { output: '', ended: Promise.resolve(null) };
  program.ended = (async () => {
    for await (const { data } of output) program.output += decoder.decode(data, { stream: true });
    return (await docker.exec.inspect(Id)).ExitCode;
  })();
  return program;
}

/** Starts a command in a container, and does not wait for its end. */
export async function begin(
  engine: Engine,
  container: string,
  command: string,
  { user, ignoreError = ignoreClosed }: { user?: string; ignoreError?: (error: unknown) => void } = {},
): Promise<Program> {
  const program = await startExec(engine, container, command, user);
  // A story can end before its programs do. Ignore only expected teardown errors; real errors stay loud.
  program.ended.catch(ignoreError);
  return program;
}

/** Starts a container that runs until the end of the story. */
export async function start({ docker }: Engine, name: string, options: CreateContainerOptions & { Image: string }): Promise<void> {
  for await (const { error } of await docker.images.pull(options.Image)) if (error) throw new Error(error);
  const { Id } = await docker.containers.create({ name, ...options });
  await docker.containers.start(Id);
}

/** How many lines of what the builds have printed are in the error. */
const LINES = 60;

/** Waits for the end of an operation on a project or an environment. `hears` gets all that the steps of a build print. */
export async function finished(events: Promise<ReadableStream<ProjectEvent | EnvironmentEvent>>, hears?: (text: string) => void): Promise<void> {
  const messages: string[] = [];
  let output = '';
  for await (const event of await events) {
    if (event.type === 'build') {
      const text = (event.logs ?? []).map(({ data }) => Buffer.from(data, 'base64').toString()).join('');
      output += text;
      hears?.(text);
    }
    if (event.type === 'message' && event.level === 'error') messages.push(event.text);
    if (event.type === 'end' && event.code) throw new Error([event.error, ...messages, ...output.split('\n').slice(-LINES)].filter(Boolean).join('\n'));
  }
}

/** Copies a folder of this PC to a new volume. */
export async function copyToVolume({ docker, cauldron }: Engine, folder: string, volume: string): Promise<void> {
  await docker.volumes.create({ Name: volume });
  const entries = readdirSync(folder, { recursive: true, withFileTypes: true });
  const pathOf = (entry: (typeof entries)[number]) => `/${relative(folder, join(entry.parentPath, entry.name))}`;
  for (const entry of entries.filter((entry) => entry.isDirectory())) await cauldron.files.createFolder({ volume }, pathOf(entry));
  const files = entries.filter((entry) => entry.isFile());
  await Promise.all(files.map((file) => cauldron.files.write({ volume }, pathOf(file), readFileSync(join(file.parentPath, file.name)))));
}
