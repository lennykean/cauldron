// A container with the real engine and machine in Node, as the computer that code for Node in the page takes for its own.

import type * as vscode from 'vscode';
import { CauldronClient, DockerClient, MessageConnection, messagePortChannel, type Connection, type Session } from '@cauldron/api-client';
import { containerHost, type Host } from '@cauldron/node-api';
import type { Environment, Program, TerminalOptions } from '../../container-tools/api.ts';

/** From core/web/cauldron.ts, which has compiler settings of its own. */
interface EngineModule {
  Cauldron: {
    start(options: { folder: string; parts: 'machine' }): Promise<{ connect(): Promise<{ port: MessagePort; disconnect(): void }>; sync(): Promise<void>; stop(): void }>;
  };
}

export interface Container {
  environment: Environment;
  host: Host;
  docker: DockerClient;
  connection: Connection;
  /** What somebody would see, the newest last. */
  terminals: TestTerminal[];
  /** Another container that runs. */
  open(container: string): Promise<Environment>;
  close(): Promise<void>;
}

/** A program with a terminal. */
export class TestTerminal {
  readonly name: string;
  output = '';
  /** Of the program. Undefined as long as it runs. */
  exitStatus: { code: number } | undefined;
  readonly closed: Promise<void>;
  readonly #input: Promise<WritableStreamDefaultWriter<Uint8Array>>;

  constructor(name: string, started: Promise<{ session: Session; exitCode(): Promise<number> }>) {
    this.name = name;
    this.#input = started.then(({ session }) => session.input.getWriter());
    this.closed = started.then(async ({ session, exitCode }) => {
      const decoder = new TextDecoder();
      for await (const { data } of session.output) this.output += decoder.decode(data, { stream: true });
      this.exitStatus = { code: await exitCode() };
    });
  }

  sendText(text: string): void {
    void this.#input.then((input) => input.write(new TextEncoder().encode(`${text}\n`)));
  }

  show(): void {}
  dispose(): void {
    void this.#input.then((input) => input.close()).catch(() => {});
  }
}

/** `folder` keeps the images, so that the next test does not have to download them. */
export async function startContainer({ folder, image, workingDir = '/work' }: { folder: string; image: string; workingDir?: string }): Promise<Container> {
  const { Cauldron } = (await import(new URL('../../../core/web/cauldron.ts', import.meta.url).href)) as EngineModule;
  const engine = await Cauldron.start({ folder, parts: 'machine' });
  const { port, disconnect } = await engine.connect();
  const connection = new MessageConnection(messagePortChannel(port));
  const [docker, cauldron] = [new DockerClient(connection), new CauldronClient(connection)];
  const images = await docker.images.list();
  if (!images.some(({ RepoTags }) => RepoTags?.includes(image))) for await (const _ of await docker.images.pull(image));
  const { Id: own } = await docker.containers.create({ Image: image, Cmd: ['sleep', '100000'], WorkingDir: workingDir });
  await docker.containers.start(own);
  const terminals: TestTerminal[] = [];
  const open = async (name: string): Promise<Environment> => {
    const { Id: container, Config } = await docker.containers.inspect(name);
    const folder = Config.WorkingDir || '/';
    const variables = Object.fromEntries((Config.Env ?? []).map((entry) => [entry.slice(0, entry.indexOf('=')), entry.slice(entry.indexOf('=') + 1)]));
    const env = { ...variables, HOME: '/root', HOSTNAME: container.slice(0, 12) };
    return {
      container,
      name,
      folder,
      user: 'root',
      home: '/root',
      env,
      spawn: (command, args = [], options = {}) => spawn(docker, cauldron, container, [command, ...args], { cwd: options.cwd ?? folder, env: { ...env, ...options.env } }),
      connect: (port) => cauldron.connect(container, port),
      openTerminal(options) {
        const terminal = new TestTerminal(options.name, startInTerminal(docker, container, { cwd: folder, ...options, env: { ...env, ...options.env } }));
        terminals.push(terminal);
        return terminal as unknown as vscode.Terminal;
      },
    };
  };
  const environment = await open(own);
  return {
    environment,
    host: containerHost(connection, environment),
    docker,
    connection,
    terminals,
    open,
    async close() {
      // A shell that still runs keeps the files busy when both happen at once.
      await docker.containers.stop(own, { timeout: 0 });
      await docker.containers.remove(own, { force: true });
      disconnect();
      await engine.sync();
      engine.stop();
    },
  };
}

const asList = (env: Readonly<Record<string, string | undefined>>) => Object.entries(env).flatMap(([name, value]) => (value === undefined ? [] : [`${name}=${value}`]));

async function startInTerminal(docker: DockerClient, container: string, { command = 'sh', args = [], cwd, env = {} }: TerminalOptions) {
  const { Id: id } = await docker.exec.create(container, { Cmd: [command, ...args], WorkingDir: cwd, Env: asList({ TERM: 'xterm-256color', ...env }), Tty: true, AttachStdin: true, AttachStdout: true, AttachStderr: true });
  const session = await docker.exec.start(id, { tty: true });
  return { session, exitCode: async () => (await docker.exec.inspect(id)).ExitCode ?? 0 };
}

function spawn(docker: DockerClient, cauldron: CauldronClient, container: string, command: string[], { cwd, env }: { cwd: string; env: Record<string, string | undefined> }): Program {
  const stdin = new TransformStream<Uint8Array, Uint8Array>();
  const [stdout, stderr] = [new TransformStream<Uint8Array, Uint8Array>(), new TransformStream<Uint8Array, Uint8Array>()];
  const started = (async () => {
    const { Id: id } = await docker.exec.create(container, { Cmd: command, WorkingDir: cwd, Env: asList(env), AttachStdin: true, AttachStdout: true, AttachStderr: true });
    return { id, session: await docker.exec.start(id) };
  })();
  const ended = started.then(async ({ id, session }) => {
    stdin.readable.pipeTo(session.input).catch(() => {});
    const writers = { stdout: stdout.writable.getWriter(), stderr: stderr.writable.getWriter() };
    for await (const { stream, data } of session.output) await writers[stream].write(data).catch(() => {});
    for (const writer of Object.values(writers)) writer.close().catch(() => {});
    const { ExitCode: code, Pid } = await docker.exec.inspect(id);
    if (!Pid && (code === 126 || code === 127)) throw Object.assign(new Error(`Cannot run ${command[0]}`), { code: code === 127 ? 'ENOENT' : 'EACCES' });
    return { code, signal: null };
  });
  ended.catch(() => {});
  return {
    stdin: stdin.writable,
    stdout: stdout.readable,
    stderr: stderr.readable,
    ended,
    // Only if somebody asks. Otherwise, nobody would handle its failure.
    get pid() {
      return started.then(async ({ id }) => (await docker.exec.inspect(id)).Pid);
    },
    kill: (signal) => void started.then(({ id }) => cauldron.kill(id, signal)).catch(() => {}),
  };
}
