// The containers of the project, for the tools of agents. All requests have the limits of a program in the container of
// the window, and a person is asked before something changes.

import { ApiError, CauldronClient, DockerClient, inContainer, type AskToAct, type Connection } from '@cauldron/api-client';
import type { ChangeAct, ContainerInfo, Containers, NewContainer } from '../../../agents/src/containers.ts';
import type { Environment } from '../../api.ts';
import { startProgram, variables } from '../programs.ts';

/** Rejects if agents may not see the editor of this project. */
export async function checkSight(cauldron: CauldronClient, project: string): Promise<void> {
  const { lines } = await cauldron.access.get(project);
  if (lines.find(({ id }) => id === 'agents/see')?.state === 'always') return;
  throw new Error(`Agents may not see the editor of ${project}. The person can allow it: they click ${project} at the top left, then Access.`);
}

export class ProjectContainers implements Containers {
  readonly #docker: DockerClient;
  readonly #cauldron: CauldronClient;
  readonly #here: Pick<Environment, 'container' | 'name'>;
  readonly #project: string;
  readonly #who: Pick<AskToAct, 'agent' | 'session'>;

  constructor(connection: Connection, here: Pick<Environment, 'container' | 'name'>, project: string, who: Pick<AskToAct, 'agent' | 'session'>) {
    const limited = inContainer(connection, here.container);
    [this.#docker, this.#cauldron, this.#here, this.#project, this.#who] = [new DockerClient(limited), new CauldronClient(limited), here, project, who];
  }

  async list(): Promise<ContainerInfo[]> {
    const all = await this.#docker.containers.list({ all: true });
    return all.map(({ Id, Names, Image, Status, Ports }) => ({
      name: Names?.[0]?.slice(1) ?? Id.slice(0, 12),
      image: Image,
      status: Status,
      ports: [...new Set((Ports ?? []).map(({ PublicPort, PrivatePort, Type }) => `${PublicPort ? `${PublicPort}->` : ''}${PrivatePort}/${Type}`))],
      isHere: Id === this.#here.container,
    }));
  }

  async logs(name: string, lines: number, signal: AbortSignal): Promise<string> {
    const decoder = new TextDecoder();
    let text = '';
    for await (const { data } of await this.#docker.containers.logs(name, { tail: lines, signal })) text += decoder.decode(data, { stream: true });
    return text;
  }

  async run(name: string, command: string, onOutput: (text: string) => void, signal: AbortSignal): Promise<number> {
    await this.#ask('run', name, signal, command);
    const program = startProgram(this.#docker, this.#cauldron, { container: name, command: ['/bin/sh', '-c', command] });
    const stop = () => program.kill('SIGKILL');
    signal.addEventListener('abort', stop, { once: true });
    try {
      const read = async (output: ReadableStream<Uint8Array>) => {
        const decoder = new TextDecoder();
        for await (const piece of output) onOutput(decoder.decode(piece, { stream: true }));
      };
      const [{ code }] = await Promise.all([program.ended, read(program.stdout), read(program.stderr), program.stdin.close()]);
      signal.throwIfAborted();
      return code ?? -1;
    } finally {
      signal.removeEventListener('abort', stop);
    }
  }

  async change(name: string, act: ChangeAct, signal: AbortSignal): Promise<void> {
    await this.#ask(act, name, signal);
    const { containers } = this.#docker;
    if (act === 'remove') await containers.remove(name, { force: true });
    else await containers[act](name);
  }

  async create({ image, name, command, env }: NewContainer, signal: AbortSignal): Promise<{ name: string; address: string }> {
    const whole = `${this.#project}-${name}`;
    const settings = variables(env).flatMap((one) => ['--env', one]);
    const words = ['docker', 'run', '--detach', '--name', whole, ...settings, ...(command === undefined ? [image] : ['--entrypoint', '/bin/sh', image, '-c', command])];
    await this.#ask('create', image, signal, words.map(quoted).join(' '));
    const { containers, images } = this.#docker;
    await images.inspect(image, { signal }).catch(async (error) => {
      if (!(error instanceof ApiError) || error.status !== 404) throw error;
      for await (const _ of await images.pull(image, { signal }));
    });
    // In the network of the window's container, so that programs there find it.
    const { NetworkSettings, HostConfig } = await containers.inspect(this.#here.container, { signal });
    const network = Object.keys(NetworkSettings.Networks)[0] ?? HostConfig.NetworkMode ?? 'bridge';
    const hasNames = network !== 'bridge';
    const { Id } = await containers.create({
      name: whole,
      Image: image,
      Env: variables(env),
      ...(command !== undefined && { Entrypoint: ['/bin/sh', '-c'], Cmd: [command] }),
      HostConfig: { NetworkMode: network },
      ...(hasNames && { NetworkingConfig: { EndpointsConfig: { [network]: { Aliases: [name] } } } }),
    });
    await containers.start(Id);
    const { State, NetworkSettings: its } = await containers.inspect(Id);
    if (!State.Running) throw new Error(`${whole} has ended with code ${State.ExitCode}. read_logs says more.`);
    const address = its.Networks[network]?.IPAddress;
    return { name: whole, address: hasNames ? `Other containers of the environment reach it as ${name}.` : `Other containers reach it at ${address}.` };
  }

  /** Rejects if the person says no. The agent gets the message. */
  #ask(act: AskToAct['act'], what: string, signal: AbortSignal, command?: string): Promise<void> {
    const wish: AskToAct = { ...this.#who, act, what, ...(command !== undefined && { command }) };
    return this.#cauldron.access.ask(wish, { signal });
  }
}

/** As a shell needs it. */
const quoted = (word: string) => (/^[\w@%+=:,./-]+$/.test(word) ? word : `'${word.replaceAll("'", "'\\''")}'`);
