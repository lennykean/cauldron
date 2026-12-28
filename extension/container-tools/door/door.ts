// The only way of an installed extension's worker into a container.
//
// The extension is foreign code. So it does not say what it wants to start, or where: there is one program, which comes
// from us, and it runs as in a terminal of the window's project. What this program does for the extension is limited by
// the container, as for everything else in there. The door only copies bytes, and never looks at them.
//
// For each program, the worker sends a message with three ports: for its input, its output and its errors. They are
// apart because different threads can use them. On each port:
// - a `Uint8Array` is data
// - a number says that so many bytes have been taken, and as many more may come
// - `null` from the door is the end. A text instead of it says why there is no program
// The program ends when anything else than data comes on the port for its input, such as `null`.

import type { Program } from '../api.ts';

/** Makes Linux calls for a worker of the page. See cli/tools. */
export const PROGRAM = '/opt/cauldron/libexec/calls';

/** How much may come on a port before the other side has taken it. */
export const WINDOW = 4 << 20;
const PIECE = 1 << 20;
/** An extension that starts other scripts has one program for each. */
const MOST = 32;
/** The program ends by itself when its input does. In milliseconds. */
const PATIENCE = 2000;

/** Starts the program in the project of the window. */
export type StartProgram = () => Promise<Program>;

/**
 * Takes the ports of one worker. Whoever ends the worker has to call the function that this returns, which ends all of
 * its programs: Chrome does not say when the other side of a port is gone. Node does, with the event `close`.
 */
export function serveDoors(doors: MessagePort, start: StartProgram): () => void {
  const open = new Map<MessagePort, AbortController>();
  doors.onmessage = ({ ports }: MessageEvent) => {
    const [input, output, errors] = ports;
    if (ports.length !== 3 || open.size >= MOST) {
      for (const port of ports) finish(port, ports.length === 3 ? `There are ${MOST} programs already` : 'A program needs three ports');
      return;
    }
    const left = new AbortController();
    open.set(input!, left);
    void serveDoor(input!, output!, errors!, start, left).finally(() => open.delete(input!));
  };
  const end = () => {
    doors.close();
    for (const left of open.values()) left.abort();
  };
  doors.addEventListener('close', end);
  return end;
}

function finish(port: MessagePort, why: string | null): void {
  port.postMessage(why);
  port.close();
}

/** Resolves when the program has ended. */
async function serveDoor(input: MessagePort, output: MessagePort, errors: MessagePort, start: StartProgram, left: AbortController): Promise<void> {
  const leave = () => left.abort();
  // The worker can send its first bytes before the program is there.
  const { promise: stdin, resolve: setStdin } = Promise.withResolvers<WritableStreamDefaultWriter<Uint8Array>>();
  let waiting = 0;
  input.onmessage = ({ data }: MessageEvent<unknown>) => {
    // Our own side of the worker sends nothing else and waits for room. So this is somebody else.
    if (!(data instanceof Uint8Array) || !data.length || waiting + data.length > WINDOW) return leave();
    const { length } = data;
    waiting += length;
    stdin.then((writer) => writer.write(data)).then(() => {
      waiting -= length;
      input.postMessage(length);
      // The program may stop reading and still have something to say.
    }, () => {});
  };
  for (const port of [input, output, errors]) port.addEventListener('messageerror', leave);
  input.addEventListener('close', leave);

  let why: string | null = null;
  try {
    const program = await start();
    const writer = program.stdin.getWriter();
    setStdin(writer);
    const ended = program.ended.then(() => {}, ({ message }: Error) => void (why = message));
    let patience: ReturnType<typeof setTimeout> | undefined;
    const end = () => {
      writer.close().catch(() => {});
      patience = setTimeout(() => program.kill('SIGKILL'), PATIENCE);
    };
    if (left.signal.aborted) end();
    else left.signal.addEventListener('abort', end);
    await Promise.all([ended, send(program.stdout, output, left), send(program.stderr, errors, left)]);
    clearTimeout(patience);
  } catch (error) {
    why = error instanceof Error ? error.message : String(error);
  }
  for (const port of [input, output, errors]) finish(port, why);
}

/** Resolves at the end of the stream. Nobody hears the rest after `left`, but the program must not wait for a reader. */
async function send(stream: ReadableStream<Uint8Array>, port: MessagePort, left: AbortController): Promise<void> {
  /** What the worker has not taken yet. */
  let unused = 0;
  let onRoom = () => {};
  port.onmessage = ({ data }: MessageEvent<unknown>) => {
    if (!Number.isInteger(data) || (data as number) <= 0 || (data as number) > unused) return left.abort();
    unused -= data as number;
    onRoom();
  };
  left.signal.addEventListener('abort', () => onRoom());
  for await (const data of stream) {
    for (let at = 0; at < data.length; ) {
      while (unused >= WINDOW && !left.signal.aborted) await new Promise<void>((resolve) => (onRoom = resolve));
      if (left.signal.aborted) break;
      const piece = data.slice(at, at + Math.min(WINDOW - unused, PIECE));
      unused += piece.length;
      at += piece.length;
      port.postMessage(piece, [piece.buffer]);
    }
  }
}
