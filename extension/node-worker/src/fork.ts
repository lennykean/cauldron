// Runs programs for Node in workers of the page, for `fork` of node-api.

import type { ForkedProgram, ForkOptions } from '@cauldron/node-api';
import type { Seat } from '@cauldron/sync-files';
import type { FromProgram, ProgramStart, ToProgram } from './protocol.ts';

export interface WorkerOptions {
  /** The address of `node-worker.js` from build.ts. */
  worker: string;
  home: string;
  user: string;
  /** Returns a new place where the program can ask for files. */
  seat(): Seat;
  /** For `shareNames` of node-api. */
  names?: SharedArrayBuffer;
}

let nextPid = 2;

/** The program ends as soon as somebody sends it a signal, whichever it is. */
export function forkInWorker({ worker, home, user, seat, names }: WorkerOptions, script: string, args: readonly string[], { cwd = '/', env, execArgv }: ForkOptions): ForkedProgram {
  const pid = nextPid++;
  const thread = new Worker(worker, { name: `node ${script}` });
  const { port1: port, port2 } = new MessageChannel();
  const place = seat();
  const start: ProgramStart = { script, args, execArgv, cwd, env, home, user, pid, seat: place, names, port: port2 };
  thread.postMessage(start, [port2, place.questions]);

  const say = (message: ToProgram) => port.postMessage(message);
  const [stdout, stderr] = [new Output(), new Output()];
  const { promise: ended, resolve } = Promise.withResolvers<{ code: number | null; signal: string | null }>();
  const waiting: unknown[] = [];
  let listener = (message: unknown): void => void waiting.push(message);
  const end = (code: number | null, signal: string | null = null) => {
    thread.terminate();
    port.close();
    stdout.end();
    stderr.end();
    resolve({ code, signal });
  };
  port.onmessage = ({ data }: MessageEvent<FromProgram>) => {
    if (data.type === 'message') listener(JSON.parse(data.json));
    else if (data.type === 'exit') end(data.code);
    else (data.descriptor === 1 ? stdout : stderr).add(data.data);
  };
  // The worker catches the errors of the program. This is one of the worker itself, or it did not even load.
  thread.onerror = (event) => {
    event.preventDefault();
    stderr.add(new TextEncoder().encode(`${event.message || `Cannot load ${worker}`}\n`));
    end(1);
  };

  return {
    stdin: new WritableStream({
      write: (data) => say({ type: 'input', data }),
      close: () => say({ type: 'input', data: null }),
    }),
    stdout: stdout.stream,
    stderr: stderr.stream,
    ended,
    pid: Promise.resolve(pid),
    kill: (signal = 'SIGTERM') => end(null, signal),
    send: (message) => say({ type: 'message', json: JSON.stringify(message) }),
    onMessage(next) {
      listener = next;
      for (const message of waiting.splice(0)) next(message);
    },
  };
}

/** A stream that goes on when nobody reads it. */
class Output {
  #controller!: ReadableStreamDefaultController<Uint8Array>;
  #isOpen = true;
  readonly stream = new ReadableStream<Uint8Array>({
    start: (controller) => void (this.#controller = controller),
    cancel: () => void (this.#isOpen = false),
  });

  add(data: Uint8Array): void {
    if (this.#isOpen) this.#controller.enqueue(data);
  }
  end(): void {
    if (this.#isOpen) this.#controller.close();
    this.#isOpen = false;
  }
}
