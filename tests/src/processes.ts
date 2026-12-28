// Starting programs on this PC, with time limits and without leftovers.
import { type ChildProcess, spawn } from 'node:child_process';

export interface Finished {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: Buffer;
  stderr: Buffer;
  ms: number;
  timedOut: boolean;
}

export interface Options {
  input?: string | Buffer;
  limitSeconds: number;
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  /** Called when the time is over, before the program is killed. */
  onTimeout?: () => void;
  /** Output beyond this many bytes is dropped, for each stream. */
  maxOutput?: number;
}

const running = new Set<ChildProcess>();

// A test run that is stopped must not leave programs behind.
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
  process.on(signal, () => {
    for (const child of running) child.kill('SIGKILL');
    process.exit(130);
  });
}
process.on('exit', () => {
  for (const child of running) child.kill('SIGKILL');
});

export function run(command: string, args: string[], options: Options): Promise<Finished> {
  const start = performance.now();
  const { promise, resolve } = Promise.withResolvers<Finished>();
  const child = spawn(command, args, { env: options.env, cwd: options.cwd, stdio: ['pipe', 'pipe', 'pipe'] });
  running.add(child);

  const limit = options.maxOutput ?? 16 << 20;
  const collect = (stream: NodeJS.ReadableStream): Buffer[] => {
    const chunks: Buffer[] = [];
    let size = 0;
    stream.on('data', (chunk: Buffer) => {
      if (size < limit) chunks.push(chunk);
      size += chunk.length;
    });
    return chunks;
  };
  const stdout = collect(child.stdout);
  const stderr = collect(child.stderr);
  child.stdin.on('error', () => {}); // The program may end before it has read everything.
  child.stdin.end(options.input ?? '');

  let timedOut = false;
  let done = false;
  const finish = (code: number | null, signal: NodeJS.Signals | null): void => {
    if (done) return;
    done = true;
    clearTimeout(timer);
    running.delete(child);
    resolve({
      code,
      signal,
      stdout: Buffer.concat(stdout),
      stderr: Buffer.concat(stderr),
      ms: Math.round(performance.now() - start),
      timedOut,
    });
  };
  const timer = setTimeout(() => {
    timedOut = true;
    options.onTimeout?.();
    child.kill('SIGKILL');
    // Somebody else may still have the other end of the pipes.
    setTimeout(() => finish(null, 'SIGKILL'), 2000).unref();
  }, options.limitSeconds * 1000);
  child.on('error', (error) => {
    stderr.push(Buffer.from(String(error)));
    finish(null, null);
  });
  child.on('close', finish);
  return promise;
}

/** Runs something that has to succeed. Returns its output. */
export async function mustRun(command: string, args: string[], options: Options): Promise<string> {
  const { code, stdout, stderr, timedOut } = await run(command, args, options);
  if (code !== 0) {
    const reason = timedOut ? `took longer than ${options.limitSeconds} seconds` : `failed with ${code}`;
    throw new Error(`${command} ${args.slice(0, 6).join(' ')} ${reason}\n${stdout}${stderr}`.slice(-4000));
  }
  return stdout.toString();
}

/** Calls `work` for all items, some at the same time. */
export async function inParallel<T>(items: Iterable<T>, jobs: number, work: (item: T) => Promise<void>): Promise<void> {
  const queue = [...items];
  const worker = async (): Promise<void> => {
    for (let item = queue.shift(); item !== undefined; item = queue.shift()) await work(item);
  };
  await Promise.all(Array.from({ length: jobs }, worker));
}
