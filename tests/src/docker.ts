// Real Docker, in the project's own VM. It says what is right.
//
// This uses Docker's API and not its command line. That can give a program a terminal
// without having one itself, and says when the program really started and ended:
// `docker run` takes up to a second more than the program when the PC is busy.
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { type ClientRequest, type IncomingMessage, request } from 'node:http';
import type { Socket } from 'node:net';
import { getImage, type Image } from './images.ts';
import { withSlot } from './slots.ts';
import type { Command, Outcome, Target } from './types.ts';
import { typist } from './typist.ts';

/** Output beyond this many bytes is dropped, for each stream. */
const maxOutput = 16 << 20;

export class Docker implements Target {
  readonly name = 'docker';
  readonly #limits: object;

  /** `limits` are fields of the API's `HostConfig`, for example to run programs on a slower CPU. */
  constructor(limits: object = {}) {
    this.#limits = limits;
  }

  async run(command: Command, limitSeconds: number): Promise<Outcome> {
    const image = await getImage(command.image);
    return withSlot('container', () => this.#run(image, command, limitSeconds));
  }

  async #run({ platform, reference }: Image, command: Command, limitSeconds: number): Promise<Outcome> {
    const name = `cauldron-testrig-${randomBytes(6).toString('hex')}`;
    const body = {
      Image: reference,
      ...(command.entrypoint
        ? { Cmd: command.args.length ? command.args : undefined }
        : { Entrypoint: command.args, Cmd: [] }),
      Env: command.env,
      User: command.user,
      WorkingDir: command.workingDir,
      Hostname: 'test',
      Tty: command.terminal ?? false,
      OpenStdin: true,
      StdinOnce: true,
      HostConfig: {
        NetworkMode: command.internet ? 'bridge' : 'none',
        Memory: 2 * 1024 ** 3,
        NanoCpus: 4e9,
        ConsoleSize: [24, 80],
        Binds: [
          ...(command.files ?? []).map(({ from, path }) => `${from}:${path}:ro`),
          ...(command.folders ?? []).map(({ from, path, writable }) => `${from}:${path}${writable ? '' : ':ro'}`),
        ],
        ...this.#limits,
      },
    };
    const outcome: Outcome = { code: null, stdout: '', stderr: '', ms: 0, timedOut: false };
    running.add(name);
    try {
      await call('POST', `/containers/create?name=${name}&platform=linux/${platform}`, body);
      const socket = await attach(name);
      const output = read(socket, command);
      const problem = await call('POST', `/containers/${name}/start`).then(() => null, (error: DockerError) => error);
      if (problem) {
        socket.destroy();
        // The codes of `docker run`, for programs that do not exist or are not executable.
        if (/executable file not found|no such file or directory/.test(problem.message)) outcome.code = 127;
        else if (/permission denied|exec format error/.test(problem.message)) outcome.code = 126;
        else outcome.broken = problem.message;
        return { ...outcome, stderr: problem.message };
      }
      outcome.timedOut = await isLate(output, limitSeconds);
      if (outcome.timedOut) await call('POST', `/containers/${name}/kill`).catch(() => {});
      else outcome.code = ((await call('POST', `/containers/${name}/wait`)) as { StatusCode: number }).StatusCode;
      const [stdout, stderr] = await output;
      const { State: state } = (await call('GET', `/containers/${name}/json`)) as { State: State };
      const ms = Math.round(Date.parse(state.FinishedAt) - Date.parse(state.StartedAt));
      return { ...outcome, stdout: stdout.toString(), stderr: stderr.toString(), ms };
    } catch (error) {
      return { ...outcome, broken: String(error) };
    } finally {
      await call('DELETE', `/containers/${name}?force=1&v=1`).catch(() => {});
      running.delete(name);
    }
  }

  async close(): Promise<void> {}
}

interface State {
  StartedAt: string;
  FinishedAt: string;
}

/** Containers that have to go if the runner is stopped. */
const running = new Set<string>();
process.on('exit', () => {
  if (running.size === 0) return;
  try {
    execFileSync('docker', ['rm', '-f', '-v', ...running], { stdio: 'ignore', timeout: 30_000 });
  } catch {
    // Some of them are gone already.
  }
});

async function isLate(work: Promise<unknown>, limitSeconds: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<boolean>((resolve) => (timer = setTimeout(() => resolve(true), limitSeconds * 1000)));
  try {
    return await Promise.race([work.then(() => false), late]);
  } finally {
    clearTimeout(timer);
  }
}

class DockerError extends Error {}

let socketPath: string | undefined;

function send(method: string, path: string, headers: Record<string, string>): ClientRequest {
  socketPath ??= execFileSync('docker', ['context', 'inspect', '--format', '{{.Endpoints.docker.Host}}'], {
    encoding: 'utf8',
  }).trim().replace(/^unix:\/\//, '');
  return request({ socketPath, method, path: `/v1.47${path}`, headers });
}

async function readAnswer(answer: IncomingMessage): Promise<unknown> {
  const text = Buffer.concat(await answer.toArray()).toString();
  const body = text && answer.headers['content-type']?.includes('json') ? JSON.parse(text) : text;
  if (answer.statusCode! >= 400) throw new DockerError(body.message ?? text);
  return body;
}

/** Makes a call to Docker's API. Returns the answer, or throws what it says about a problem. */
export function call(method: string, path: string, body?: object): Promise<unknown> {
  const { promise, resolve, reject } = Promise.withResolvers<unknown>();
  const sent = send(method, path, body ? { 'Content-Type': 'application/json' } : {});
  sent.on('response', (answer) => resolve(readAnswer(answer))).on('error', reject);
  sent.end(body && JSON.stringify(body));
  return promise;
}

/** The connection to a container's standard files. Has to exist before the container starts. */
export const attach = (container: string): Promise<Socket> =>
  connect(`/containers/${container}/attach?stream=1&stdin=1&stdout=1&stderr=1`);

/** Makes a call that turns into a connection to a program. */
export function connect(path: string, body?: object): Promise<Socket> {
  const { promise, resolve, reject } = Promise.withResolvers<Socket>();
  const type = body && { 'Content-Type': 'application/json' };
  const sent = send('POST', path, { Connection: 'Upgrade', Upgrade: 'tcp', ...type });
  sent.on('upgrade', (_answer, socket: Socket, head: Buffer) => {
    if (head.length) socket.unshift(head);
    resolve(socket);
  });
  sent.on('response', (answer) => readAnswer(answer).then(() => reject(new Error(`No connection for ${path}`)), reject));
  sent.on('error', reject);
  sent.end(body && JSON.stringify(body));
  return promise;
}

/** Sends the input, and collects standard output and standard error until the program ends. */
async function read(socket: Socket, { terminal, input, typing }: Command): Promise<[Buffer, Buffer]> {
  const streams: { chunks: Buffer[]; size: number }[] = [1, 2].map(() => ({ chunks: [], size: 0 }));
  const add = (stream: number, chunk: Buffer): void => {
    if (streams[stream].size < maxOutput) streams[stream].chunks.push(chunk);
    streams[stream].size += chunk.length;
  };
  const { promise, resolve } = Promise.withResolvers<void>();
  socket.on('error', () => resolve()).on('close', () => resolve());

  if (typing) {
    const type = typist(typing);
    const next = (chunk: string): void => type(chunk).forEach((text) => socket.write(text));
    next('');
    socket.on('data', (chunk: Buffer) => next(chunk.toString('latin1')));
  } else if (terminal) {
    if (input) socket.write(input);
  } else {
    socket.end(input ?? '');
  }

  // Without a terminal, both streams come in one: a header of 8 bytes says which one, and how long.
  let rest: Buffer = Buffer.alloc(0);
  socket.on('data', (chunk: Buffer) => {
    if (terminal) return add(0, chunk);
    rest = rest.length ? Buffer.concat([rest, chunk]) : chunk;
    while (rest.length >= 8 && rest.length >= 8 + rest.readUInt32BE(4)) {
      const end = 8 + rest.readUInt32BE(4);
      add(rest[0] === 2 ? 1 : 0, rest.subarray(8, end));
      rest = rest.subarray(end);
    }
  });
  await promise;
  return [Buffer.concat(streams[0].chunks), Buffer.concat(streams[1].chunks)];
}
