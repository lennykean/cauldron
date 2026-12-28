// What the attack needs from Cauldron, whether it runs in Node or in a page.
import { execFile, spawn } from 'node:child_process';
import { request as send } from 'node:http';
import { createInterface } from 'node:readline';

/** Cauldron with stored data of its own. A test can end it at any moment, and open it again. */
export interface Cauldron {
  /** The socket for clients of Docker, while it runs. */
  readonly socket: string;
  /** All ways in which it can end, the most sudden one first. */
  readonly ways: readonly string[];
  /** Opens it with the data of the last time, and waits until it answers. */
  start(): Promise<void>;
  /** Ends it, also in the middle of a start. Returns when that was, as `performance.now()`. */
  end(way: string): Promise<number>;
}

export interface Answer {
  status: number;
  body: Buffer;
}

/** How long a request may take, in milliseconds. If the engine has stopped, this has to be told and not waited for. */
const PATIENCE = 60_000;

/** Sends one request to the engine. */
export function request({ socket }: Cauldron, method: string, path: string, body?: string | Uint8Array, type = 'application/json'): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const headers = { ...(body !== undefined && { 'content-type': type, 'content-length': Buffer.byteLength(body) }) };
    const asking = send({ socketPath: socket, method, path, headers, agent: false, signal: AbortSignal.timeout(PATIENCE) }, (answer) => {
      const pieces: Buffer[] = [];
      answer.on('data', (piece) => pieces.push(piece));
      answer.on('error', reject);
      answer.on('end', () => {
        if (answer.complete) resolve({ status: answer.statusCode!, body: Buffer.concat(pieces) });
        else reject(new Error('The answer has no end'));
      });
    });
    asking.on('error', reject);
    asking.end(body);
  });
}

/** Asks for JSON. Every status but a good one is an error. */
export async function ask<T>(cauldron: Cauldron, method: string, path: string, body?: unknown): Promise<T> {
  const answer = await request(cauldron, method, path, body === undefined ? undefined : JSON.stringify(body));
  const text = answer.body.toString();
  if (answer.status >= 300) throw new Error(`${method} ${path}: ${answer.status} ${text.trim()}`);
  return (text ? JSON.parse(text) : undefined) as T;
}

const environment = ({ socket }: Cauldron) => ({ ...process.env, DOCKER_HOST: `unix://${socket}`, DOCKER_CONTEXT: '' });

/** The command `docker` of this PC. Returns its output. */
export function docker(cauldron: Cauldron, args: string[], { input = '', seconds = 240 }: { input?: string; seconds?: number } = {}): Promise<string> {
  return new Promise((resolve, reject) => {
    const options = { env: environment(cauldron), maxBuffer: 1 << 28, timeout: seconds * 1000, killSignal: 'SIGKILL' as const };
    const child = execFile('docker', args, options, (error, stdout, stderr) => {
      if (!error) return resolve(stdout);
      const why = error.killed ? `no end after ${seconds} s` : `exit code ${error.code}`;
      reject(new Error(`docker ${args.slice(0, 6).join(' ').slice(0, 200)}: ${why}\n${(stderr + stdout).trim().slice(-2000)}`));
    });
    child.stdin!.on('error', () => {});
    child.stdin!.end(input);
  });
}

/**
 * Runs a program in a container, and hands over every line as soon as it is there. Returns when the program or
 * Cauldron ends, with the last words of the program.
 */
export async function follow(cauldron: Cauldron, container: string, command: string[], onLine: (line: string) => void): Promise<string> {
  const child = spawn('docker', ['exec', container, ...command], { env: environment(cauldron), stdio: ['ignore', 'pipe', 'pipe'] });
  let errors = '';
  child.stderr.on('data', (piece) => (errors = (errors + piece).slice(-2000)));
  const closed = new Promise((resolve) => child.on('close', resolve));
  for await (const line of createInterface(child.stdout)) onLine(line);
  await closed;
  return errors.trim();
}

/** Starts a container that stays, from an image that may have to be pulled first. */
export const keep = (cauldron: Cauldron, name: string, options: string[], image: string, command: string[] = []): Promise<string> =>
  docker(cauldron, ['run', '-d', '--name', name, ...options, image, ...command]);
