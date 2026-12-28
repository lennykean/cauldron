// Programs that the editor and its extensions run in a container, without a terminal.

import type { CauldronClient, DockerClient } from '@cauldron/api-client';
import type { Ending, Program } from '../api.ts';

export interface Order {
  /** The ID. */
  container: string;
  command: string[];
  folder?: string;
  env?: Readonly<Record<string, string | undefined>>;
  user?: string;
}

/** The program waits while this much of one output is unread. */
const UNREAD = 1 << 20;

/** The usual ones. An exit code tells about a signal only by its number. */
const SIGNALS: Record<string, number> = { SIGHUP: 1, SIGINT: 2, SIGQUIT: 3, SIGABRT: 6, SIGKILL: 9, SIGUSR1: 10, SIGSEGV: 11, SIGUSR2: 12, SIGPIPE: 13, SIGTERM: 15 };

const running = new Set<Program>();

/** Otherwise they would go on when nobody is there any more. */
export function endPrograms(): void {
  for (const program of running) program.kill();
}

export function startProgram(docker: DockerClient, cauldron: CauldronClient, { container, command, folder, env, user }: Order): Program {
  const stdin = new TransformStream<Uint8Array, Uint8Array>();
  const stdout = pipe();
  const stderr = pipe();
  const order = { Cmd: command, Env: variables(env), WorkingDir: folder, User: user, AttachStdin: true, AttachStdout: true, AttachStderr: true };
  const started = docker.exec.create(container, order).then(async ({ Id }) => ({ id: Id, session: await docker.exec.start(Id) }));
  let killedBy: string | undefined;

  const run = async (): Promise<Ending> => {
    const noInput = new AbortController();
    const outputs = { stdout: stdout.writable.getWriter(), stderr: stderr.writable.getWriter() };
    try {
      const { id, session } = await started;
      stdin.readable.pipeTo(session.input, { signal: noInput.signal }).catch(() => {});
      const decoder = new TextDecoder();
      let beginning = '';
      for await (const { stream, data } of session.output) {
        if (beginning.length < 1000) beginning += decoder.decode(data, { stream: true });
        // It fails when nobody wants to read any more. The program does not have to know.
        await outputs[stream].write(data).catch(() => {});
      }
      const { ExitCode: code, Pid } = await docker.exec.inspect(id);
      // The engine has the reason in the output, as Docker.
      if (!Pid && (code === 126 || code === 127)) throw failure(command[0]!, beginning);
      return killedBy && code === 128 + SIGNALS[killedBy]! ? { code: null, signal: killedBy } : { code, signal: null };
    } finally {
      noInput.abort();
      for (const output of Object.values(outputs)) output.close().catch(() => {});
      running.delete(program);
    }
  };

  let pid: Promise<number> | undefined;
  const program: Program = {
    stdin: stdin.writable,
    stdout: stdout.readable,
    stderr: stderr.readable,
    ended: run(),
    get pid() {
      // Few want to know it, and it takes a request.
      return (pid ??= started.then(({ id }) => docker.exec.inspect(id)).then(async ({ Pid }) => Pid || (await program.ended, 0)));
    },
    kill(signal = 'SIGTERM') {
      killedBy = signal;
      started.then(({ id }) => cauldron.kill(id, signal)).catch(() => {});
    },
  };
  running.add(program);
  // Whoever is interested asks for it.
  program.ended.catch(() => {});
  return program;
}

/** Runs a program that only says something. Undefined if it does not work. */
export async function textOf(docker: DockerClient, cauldron: CauldronClient, order: Order): Promise<string | undefined> {
  const { stdin, stdout, stderr, ended } = startProgram(docker, cauldron, order);
  const input = stdin.close();
  const text = Promise.all([new Response(stdout as ReadableStream<Uint8Array<ArrayBuffer>>).text(), stderr.cancel(), input]);
  try {
    const { code } = await ended;
    return code === 0 ? (await text)[0] : undefined;
  } catch {
    text.catch(() => {});
    return undefined;
  }
}

/** Docker's way to write them. */
export function variables(env: Order['env'] = {}): string[] {
  return Object.entries(env).flatMap(([name, value]) => (value === undefined ? [] : [`${name}=${value}`]));
}

const pipe = () => new TransformStream<Uint8Array, Uint8Array>(undefined, undefined, new ByteLengthQueuingStrategy({ highWaterMark: UNREAD }));

function failure(command: string, text: string): Error {
  const code = /not found|no such file/i.test(text) ? 'ENOENT' : 'EACCES';
  return Object.assign(new Error(text.trim() || `Cannot run ${command}`), { code });
}
