// Node's `child_process`: starts programs in the open container.

import { EventEmitter } from 'events';
import { Readable, Writable } from 'stream';
import type { SpawnOptions } from 'child_process';
import { answerEditor } from '../edit.ts';
import { environment, type Program } from '../environment.ts';
import { variablesFor } from '../variables.ts';

export class ChildProcess extends EventEmitter {
  readonly stdin: Writable | null;
  readonly stdout: Readable | null;
  readonly stderr: Readable | null;
  readonly pid = undefined;
  killed = false;
  exitCode: number | null = null;
  signalCode: string | null = null;
  readonly #program: Program;

  constructor(program: Program, { stdio, env }: SpawnOptions = {}) {
    super();
    this.#program = program;
    const [stdin, stdout, stderr] = [0, 1, 2].map((at) => (Array.isArray(stdio) ? stdio[at] : stdio) !== 'ignore');
    const canEdit = !stdin && stderr && !!env?.GIT_EDITOR;
    const errors = canEdit ? answerEditor(program, environment().edit) : program.stderr;
    if (!stdin && !canEdit) program.stdin.close().catch(() => {});
    // The program waits when nobody reads what it has to say.
    if (!stdout) program.stdout.cancel().catch(() => {});
    if (!stderr) errors.cancel().catch(() => {});
    this.stdin = stdin ? inputOf(program) : null;
    this.stdout = stdout ? outputOf(program.stdout) : null;
    this.stderr = stderr ? outputOf(errors) : null;
    program.ended.then(({ code, signal }) => this.#end(code, signal), (error) => this.#fail(error));
  }

  kill(signal: NodeJS.Signals = 'SIGTERM'): boolean {
    if (this.exitCode !== null || this.signalCode) return false;
    this.killed = true;
    this.#program.kill(signal);
    return true;
  }

  #end(code: number | null, signal: string | null): void {
    this.exitCode = code;
    this.signalCode = signal;
    this.emit('exit', code, signal);
    const outputs = [this.stdout, this.stderr].filter((stream) => stream && !stream.closed) as Readable[];
    let open = outputs.length;
    const close = () => this.emit('close', code, signal);
    if (open === 0) return void queueMicrotask(close);
    for (const stream of outputs) {
      stream.once('close', () => --open === 0 && close());
      // As in Node: output that nobody reads does not hold up the end.
      if (!stream.readableFlowing) stream.resume();
    }
  }

  #fail(error: Error): void {
    for (const stream of [this.stdin, this.stdout, this.stderr]) stream?.destroy();
    this.emit('error', error);
  }
}

export function spawn(command: string, args: readonly string[] = [], options: SpawnOptions = {}): ChildProcess {
  const { cwd, env = {} } = options;
  return new ChildProcess(environment().spawn(command, args, { cwd: cwd as string | undefined, env: variablesFor(env, environment().env) }), options);
}

function inputOf({ stdin }: Program): Writable {
  const writer = stdin.getWriter();
  // A program that has ended reads no more. Its exit code says enough.
  writer.closed.catch(() => {});
  return new Writable({
    write: (chunk: Uint8Array, _encoding, done) => void writer.write(chunk).then(() => done(), done),
    final: (done) => void writer.close().then(() => done(), done),
    destroy: (error, done) => void writer.abort(error).catch(() => {}).then(() => done(error)),
  });
}

function outputOf(output: ReadableStream<Uint8Array>): Readable {
  const reader = output.getReader();
  return new Readable({
    read() {
      reader.read().then(
        ({ done, value }) => this.push(done ? null : Buffer.from(value.buffer, value.byteOffset, value.byteLength)),
        (error) => this.destroy(error),
      );
    },
    destroy(error, done) {
      void reader.cancel().catch(() => {}).then(() => done(error));
    },
  });
}

// VS Code only uses these on macOS and Windows.
export function exec(command: string): never {
  throw new Error(`Cannot start "${command}"`);
}
export const execFile = exec;
