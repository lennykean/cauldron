// How a program in the container tells the debugger in the page that it has started.
//
// The page has no port that programs in the container could connect to. So the debugger makes a pipe with a name (a
// FIFO) there, and each program that starts under it writes one line about itself, as JSON. Whatever makes programs do
// that is in debugger/: a script for Node.js and one for Python.

import type { Program } from '../../container-tools/api.ts';

/** What every program says, whatever else it adds. */
export interface Hello {
  /** The path of the pipe. */
  pipe: string;
  pid: number;
}

/**
 * Runs in the container, and does what the page asks for on its input: `open PATH` and `close PATH`. It answers with
 * `ready PATH`, and passes on each line that arrives in one of the pipes.
 */
const LISTENER = `
while read -r command path; do
  case $command in
    open) mkfifo -m 600 "$path" && { cat <>"$path" & echo "$!" >"$path.pid"; echo "ready $path"; } ;;
    close) [ -s "$path.pid" ] && kill "$(cat "$path.pid")" 2>/dev/null; rm -f "$path" "$path.pid" ;;
  esac
done
kill $(jobs -p) 2>/dev/null
`;

type Listener = (hello: Hello) => void;

export class Pipes {
  readonly #run: (script: string) => Program;
  /** By the path of the pipe. */
  readonly #listeners = new Map<string, Listener>();
  readonly #waiting = new Map<string, () => void>();
  /** Undefined until somebody needs it, and after it has ended with its container. */
  #input: WritableStreamDefaultWriter<Uint8Array> | undefined;

  /** `run` starts a script for `sh` in the container. */
  constructor(run: (script: string) => Program) {
    this.#run = run;
  }

  /** Resolves when programs can write there. */
  open<T extends Hello>(path: string, onHello: (hello: T) => void): Promise<void> {
    this.#listeners.set(path, onHello as Listener);
    return new Promise((resolve) => {
      this.#waiting.set(path, resolve);
      this.#say(`open ${path}`);
    });
  }

  close(path: string): void {
    const isOpen = this.#listeners.delete(path);
    if (isOpen && this.#input) this.#say(`close ${path}`);
  }

  #say(line: string): void {
    this.#input ??= this.#start();
    this.#input.write(new TextEncoder().encode(`${line}\n`)).catch(() => {});
  }

  #start(): WritableStreamDefaultWriter<Uint8Array> {
    const program = this.#run(LISTENER);
    void this.#read(program.stdout);
    void program.ended.catch(() => {}).then(() => {
      this.#input = undefined;
      // Nobody will open them any more, and whoever waits has to notice that in another way.
      for (const goOn of this.#waiting.values()) goOn();
      this.#waiting.clear();
    });
    return program.stdin.getWriter();
  }

  async #read(output: ReadableStream<Uint8Array>): Promise<void> {
    let rest = '';
    for await (const text of output.pipeThrough(new TextDecoderStream() as ReadableWritablePair<string, Uint8Array>)) {
      const lines = (rest + text).split('\n');
      rest = lines.pop()!;
      for (const line of lines) this.#hear(line);
    }
  }

  #hear(line: string): void {
    const path = /^ready (.*)$/.exec(line)?.[1];
    if (path !== undefined) {
      this.#waiting.get(path)?.();
      this.#waiting.delete(path);
    } else if (line.startsWith('{')) {
      const hello = JSON.parse(line) as Hello;
      this.#listeners.get(hello.pipe)?.(hello);
    }
  }
}
