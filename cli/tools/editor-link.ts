// The editor's half of the link to a container. The other half is a program in the container,
// /opt/cauldron/libexec/editor-link, from programs/src/link.rs. README.md describes the frames
// between them, and how to start it.
//
// This file has no imports, so that every part of the editor can use it.

/** The kinds of frames. */
const OPEN = 1;
const DATA = 2;
const ERRORS = 3;
const END = 4;
const CLOSE = 5;
const MORE = 6;

const HEADER = 12;
/** No frame has more data, so that others do not wait for long. */
const PIECE = 64 << 10;
/** How much one side may send in a channel before the other says that it has taken some of it. */
const WINDOW = 1 << 20;

const EMPTY: Uint8Array = new Uint8Array(0);
const encoder = new TextEncoder();
const decoder = new TextDecoder();

export interface Streams {
  readable: ReadableStream<Uint8Array>;
  writable: WritableStream<Uint8Array>;
}

export interface StartOptions {
  /** Otherwise the folder that the link was started in. */
  folder?: string;
  /** Added to the variables of the link. Null takes one away. */
  environment?: Record<string, string | null>;
}

export interface RunOptions extends StartOptions {
  input?: string | Uint8Array;
  /** Ends the program with SIGTERM. */
  signal?: AbortSignal;
}

/** How a program has ended: with an exit code, or by a signal such as `SIGKILL`. */
export interface Ending {
  exit: number | null;
  signal: string | null;
}

export interface Result extends Ending {
  output: Uint8Array;
  errors: Uint8Array;
}

/** A program that runs. `readable` is its output, and `writable` its input. */
export interface Running extends Streams {
  errors: ReadableStream<Uint8Array>;
  ended: Promise<Ending>;
  /** Sends a signal to it and to everything that it has started. */
  kill(signal?: string): void;
}

/** Takes connections to a port of 127.0.0.1 in the container. */
export interface Listener {
  port: number;
  /** Takes no more connections. Those that are open go on. */
  close(): void;
  closed: Promise<void>;
}

export interface Connection extends Streams {
  /** Ends both directions at once. */
  close(): void;
  /** Resolves when it is over, whoever has ended it. */
  closed: Promise<void>;
}

/** A command that somebody has called in the container, such as `code FILE`. */
export interface Command {
  name: string;
  arguments: string[];
  /** Where it was called. */
  folder: string;
  /** Its variables that begin with `CAULDRON_`, and `SSH_ASKPASS_PROMPT`. */
  environment: Record<string, string>;
  /** What it gets as input. Empty for most. */
  input: ReadableStream<Uint8Array>;
  /** Aborted when nobody waits for the answer any more, for example after Ctrl-C. */
  signal: AbortSignal;
  output(text: string): void;
  errors(text: string): void;
}

/** Returns the exit code. */
export type CommandHandler = (command: Command) => number | Promise<number>;

/** Something in the container has not worked. `code` is a name such as `ENOENT`. */
export class LinkError extends Error {
  readonly code: string;
  /** The file or folder that is the reason, if there is one. */
  readonly path: string | null;

  constructor(code: string, path: string | null = null) {
    super(path === null ? code : `${code}: ${path}`);
    this.name = 'LinkError';
    this.code = code;
    this.path = path;
  }
}

interface Close {
  exit?: number;
  signal?: string;
  error?: string;
  path?: string;
}

/** One side of a channel. */
interface Channel {
  /** Something listens now. */
  onListening?(port: number): void;
  onConnection?(connection: Connection): void;
  onData(data: Uint8Array): void;
  onErrors(data: Uint8Array): void;
  onEnd(): void;
  onClose(close: Close): void;
  sender: Sender;
}

export class EditorLink {
  /** The number of the program in the container. */
  readonly pid: number;
  /** Resolves when the program in the container has ended. */
  readonly closed: Promise<void>;

  readonly #frames: FrameWriter;
  readonly #channels = new Map<number, Channel>();
  readonly #handlers = new Map<string, CommandHandler>();
  /** The even ones belong to the container. */
  #next = 1;
  #isClosed = false;
  #answering = 0;
  #closing?: PromiseWithResolvers<boolean>;

  /** `streams` are the input and the output of the program. Waits until it is ready. */
  static async open(streams: Streams): Promise<EditorLink> {
    const frames = readFrames(streams.readable);
    const { value } = await frames.next();
    if (!value) throw new Error('The link to the container has ended before it began');
    const hello = parse(value.data) as { version?: number; pid?: number };
    if (value.kind !== OPEN || hello.version !== 1) throw new Error('The link in the container is of another version');
    return new EditorLink(frames, new FrameWriter(streams.writable), hello.pid ?? 0);
  }

  private constructor(frames: AsyncGenerator<Frame>, writer: FrameWriter, pid: number) {
    this.pid = pid;
    this.#frames = writer;
    this.closed = this.#read(frames).finally(() => this.#end());
  }

  /** Runs a program, and returns when it has ended. Throws a `LinkError` if it cannot start. */
  async run(command: readonly string[], { input, signal, ...options }: RunOptions = {}): Promise<Result> {
    signal?.throwIfAborted();
    const data = typeof input === 'string' ? encoder.encode(input) : (input ?? EMPTY);
    const output: Uint8Array[] = [];
    const errors: Uint8Array[] = [];
    const { number, sender, ended } = this.#start(command, options, data.length > 0, (sender) => ({
      onData: (data) => (output.push(data), sender.took(data.length)),
      onErrors: (data) => (errors.push(data), sender.took(data.length)),
    }));
    const kill = () => this.#frames.json(CLOSE, number, { signal: 'SIGTERM' });
    signal?.addEventListener('abort', kill);
    try {
      // A program can end before it has read everything.
      if (data.length) sender.send(data).then(() => sender.end()).catch(() => {});
      const ending = await ended;
      signal?.throwIfAborted();
      return { ...ending, output: join(output), errors: join(errors) };
    } finally {
      signal?.removeEventListener('abort', kill);
    }
  }

  /** Starts a program that is used while it runs. If it cannot start, `ended` rejects. */
  start(command: readonly string[], options: StartOptions = {}): Running {
    let output!: Receiver;
    let errors!: Receiver;
    const { number, sender, ended } = this.#start(command, options, true, (sender) => {
      output = new Receiver(sender);
      errors = new Receiver(sender);
      return { onData: (data) => output.add(data), onErrors: (data) => errors.add(data) };
    });
    ended.finally(() => (output.end(), errors.end())).catch(() => {});
    const kill = (signal = 'SIGTERM') => this.#frames.json(CLOSE, number, { signal });
    return { readable: output.stream, writable: sender.stream(() => kill()), errors: errors.stream, ended, kill };
  }

  /** Connects to something that listens in the container. A port also counts if it only listens there. */
  connect(to: { port: number } | { socket: string }): Connection {
    const number = this.#number();
    this.#frames.json(OPEN, number, to);
    return this.#connection(number);
  }

  /** Takes connections to a port in the container. Without `port`, any free one. */
  async listen({ port = 0, onConnection }: { port?: number; onConnection(connection: Connection): void }): Promise<Listener> {
    const number = this.#number();
    const listening = Promise.withResolvers<number>();
    const over = Promise.withResolvers<void>();
    this.#add(number, {
      sender: new Sender(this.#frames, number),
      onListening: listening.resolve,
      onConnection,
      onData() {},
      onErrors() {},
      onEnd() {},
      onClose: ({ error = 'ECONNABORTED' }) => {
        listening.reject(new LinkError(error));
        over.resolve();
      },
    });
    this.#frames.json(OPEN, number, { listen: port });
    return { port: await listening.promise, close: () => this.#frames.json(CLOSE, number, {}), closed: over.promise };
  }

  /** From now on, this function answers the command. Returns a function that ends this. */
  handle(command: string, handler: CommandHandler): () => void {
    this.#handlers.set(command, handler);
    return () => {
      if (this.#handlers.get(command) === handler) this.#handlers.delete(command);
    };
  }

  /** Ends the program in the container, and everything that runs through it. */
  close(): void {
    this.#frames.close();
  }

  /** Asks the listener itself, since its next command may still be in the accept queue. */
  async closeIfIdle(): Promise<boolean> {
    if (this.#isClosed) throw new LinkError('ECONNRESET');
    if (this.#closing || this.#channels.size || this.#answering) return false;
    const request = this.#closing = Promise.withResolvers<boolean>();
    try {
      this.#frames.json(OPEN, 0, { closeIfIdle: true });
      if (!await request.promise) return false;
      await this.closed;
      return true;
    } finally {
      this.#closing = undefined;
    }
  }

  #number(): number {
    if (this.#closing) throw new LinkError('EBUSY');
    const number = this.#next;
    this.#next += 2;
    return number;
  }

  #start(
    command: readonly string[],
    options: StartOptions,
    input: boolean,
    receive: (sender: Sender) => Pick<Channel, 'onData' | 'onErrors'>,
  ): { number: number; sender: Sender; ended: Promise<Ending> } {
    const number = this.#number();
    const sender = new Sender(this.#frames, number);
    const { promise, resolve, reject } = Promise.withResolvers<Ending>();
    const onClose = ({ exit, signal, error, path }: Close) => {
      if (error === undefined) resolve({ exit: exit ?? null, signal: signal ?? null });
      else reject(new LinkError(error, path));
    };
    this.#add(number, { ...receive(sender), onEnd() {}, onClose, sender });
    this.#frames.json(OPEN, number, { run: command, ...options, ...(input ? { input } : {}) });
    return { number, sender, ended: promise };
  }

  #connection(number: number): Connection {
    const sender = new Sender(this.#frames, number);
    const receiver = new Receiver(sender);
    const { promise, resolve } = Promise.withResolvers<void>();
    this.#add(number, {
      sender,
      onData: (data) => receiver.add(data),
      onErrors() {},
      onEnd: () => receiver.end(),
      onClose: ({ error, path }) => {
        if (error === undefined) receiver.end();
        else receiver.fail(new LinkError(error, path));
        resolve();
      },
    });
    const close = () => {
      if (this.#channels.has(number)) this.#frames.json(CLOSE, number, {});
    };
    return { readable: receiver.stream, writable: sender.stream(close), close, closed: promise };
  }

  #add(number: number, channel: Channel): void {
    if (this.#isClosed) queueMicrotask(() => channel.onClose({ error: 'ECONNRESET' }));
    else this.#channels.set(number, channel);
  }

  async #read(frames: AsyncGenerator<Frame>): Promise<void> {
    for await (const { kind, number, data } of frames) {
      if (kind === OPEN) {
        const { port, listener } = parse(data) as { port?: number; listener?: number };
        if (port !== undefined) this.#channels.get(number)?.onListening?.(port);
        else if (listener === undefined) {
          this.#answering++;
          void this.#answer(this.#connection(number)).finally(() => this.#answering--);
        }
        // We may have closed the listener in the meantime.
        else (this.#channels.get(listener)?.onConnection ?? ((late) => late.close()))(this.#connection(number));
        continue;
      }
      if (number === 0 && kind === CLOSE && this.#closing) {
        const { exit, error } = parse(data) as Close;
        if (error === 'EBUSY') this.#closing.resolve(false);
        else if (exit === 0) this.#closing.resolve(true);
        else this.#closing.reject(new LinkError(error ?? 'EPROTO'));
        continue;
      }
      const channel = this.#channels.get(number);
      if (!channel) continue;
      if (kind === DATA) channel.onData(data);
      else if (kind === ERRORS) channel.onErrors(data);
      else if (kind === END) channel.onEnd();
      else if (kind === MORE) channel.sender.mayGoOn(new DataView(data.buffer, data.byteOffset).getUint32(0));
      else if (kind === CLOSE) {
        this.#channels.delete(number);
        channel.sender.stop();
        channel.onClose(parse(data) as Close);
      }
    }
  }

  /** What still waits for something from the container gets an error. */
  #end(): void {
    this.#isClosed = true;
    this.#closing?.reject(new LinkError('ECONNRESET'));
    for (const channel of this.#channels.values()) {
      channel.sender.stop();
      channel.onClose({ error: 'ECONNRESET' });
    }
    this.#channels.clear();
  }

  async #answer({ readable, writable, close, closed }: Connection): Promise<void> {
    const gone = new AbortController();
    void closed.then(() => gone.abort());
    const writer = writable.getWriter();
    const say = (answer: object) => void writer.write(encoder.encode(`${JSON.stringify(answer)}\n`)).catch(() => {});
    try {
      const { line, rest } = await firstLine(readable);
      const { command: name, input, ...question } = JSON.parse(line) as Command & { command: string; input: unknown };
      const handler = this.#handlers.get(name);
      if (!handler) {
        say({ errors: `${name}: the editor does not know this command\n`, exit: 127 });
      } else {
        const command: Command = {
          ...question,
          name,
          input: input ? rest : new Blob().stream(),
          signal: gone.signal,
          output: (output) => say({ output }),
          errors: (errors) => say({ errors }),
        };
        try {
          say({ exit: await handler(command) });
        } catch (error) {
          say({ errors: `${name}: ${error instanceof Error ? error.message : error}\n`, exit: 1 });
        }
      }
      await writer.close();
    } catch {
      // The command has ended, or it was none of ours.
      close();
    }
  }
}

// --- Channels ----------------------------------------------------------------------------

/** Sends the data of one channel, but never more than the container wants. */
class Sender {
  readonly #frames: FrameWriter;
  readonly #number: number;
  #room = WINDOW;
  /** How much we have taken since the container heard about it. */
  #taken = 0;
  #isOver = false;
  #wake: (() => void) | null = null;

  constructor(frames: FrameWriter, number: number) {
    this.#frames = frames;
    this.#number = number;
  }

  async send(data: Uint8Array): Promise<void> {
    for (let at = 0; at < data.length; ) {
      while (!this.#room && !this.#isOver) await new Promise<void>((resolve) => (this.#wake = resolve));
      if (this.#isOver) throw new LinkError('EPIPE');
      const piece = data.subarray(at, at + Math.min(PIECE, this.#room));
      this.#frames.add(DATA, this.#number, piece);
      this.#room -= piece.length;
      at += piece.length;
    }
  }

  end(): void {
    if (!this.#isOver) this.#frames.add(END, this.#number, EMPTY);
  }

  mayGoOn(count: number): void {
    this.#room += count;
    this.#wake?.();
  }

  stop(): void {
    this.#isOver = true;
    this.#wake?.();
  }

  /** Somebody has taken so much of what the container has sent. */
  took(count: number): void {
    this.#taken += count;
    if (this.#taken < WINDOW / 2 || this.#isOver) return;
    const data = new Uint8Array(4);
    new DataView(data.buffer).setUint32(0, this.#taken);
    this.#frames.add(MORE, this.#number, data);
    this.#taken = 0;
  }

  stream(abort: () => void): WritableStream<Uint8Array> {
    return new WritableStream({ write: (data) => this.send(data), close: () => this.end(), abort });
  }
}

/** A stream of what arrives. It tells the container when somebody has read it. */
class Receiver {
  readonly stream: ReadableStream<Uint8Array>;
  readonly #sender: Sender;
  #controller!: ReadableStreamDefaultController<Uint8Array>;
  #isOver = false;
  /** Arrived, but not read yet when we last looked. */
  #waiting = 0;

  constructor(sender: Sender) {
    this.#sender = sender;
    this.stream = new ReadableStream<Uint8Array>(
      {
        start: (controller) => void (this.#controller = controller),
        // Called whenever somebody has read something.
        pull: () => this.#look(),
        cancel: () => void (this.#isOver = true),
      },
      { highWaterMark: WINDOW, size: ({ length }) => length },
    );
  }

  add(data: Uint8Array): void {
    // Nobody wants it any more. It still counts, or the other output of the program would stop.
    if (this.#isOver) return this.#sender.took(data.length);
    this.#waiting += data.length;
    this.#controller.enqueue(data);
    this.#look();
  }

  end(): void {
    if (this.#isOver) return;
    this.#isOver = true;
    this.#controller.close();
  }

  fail(error: Error): void {
    if (this.#isOver) return;
    this.#isOver = true;
    this.#controller.error(error);
  }

  #look(): void {
    const inStream = WINDOW - (this.#controller.desiredSize ?? WINDOW);
    this.#sender.took(this.#waiting - inStream);
    this.#waiting = inStream;
  }
}

/** Reads the first line of a stream. The rest is a stream again. */
async function firstLine(stream: ReadableStream<Uint8Array>): Promise<{ line: string; rest: ReadableStream<Uint8Array> }> {
  const reader = stream.getReader();
  let start = EMPTY;
  for (;;) {
    const end = start.indexOf(10);
    if (end >= 0) {
      const rest = start.subarray(end + 1);
      reader.releaseLock();
      const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>({
        start: (controller) => void (rest.length && controller.enqueue(rest)),
      });
      // If the connection breaks, the rest breaks with it.
      stream.pipeTo(writable).catch(() => {});
      return { line: decoder.decode(start.subarray(0, end)), rest: readable };
    }
    const { value, done } = await reader.read();
    if (done || start.length > PIECE * 16) throw new Error('There is no line');
    start = join([start, value]);
  }
}

// --- Frames --------------------------------------------------------------------------------

interface Frame {
  kind: number;
  number: number;
  data: Uint8Array;
}

/** Everything from the same moment goes in one piece, because each piece passes many hands. */
class FrameWriter {
  readonly #writer: WritableStreamDefaultWriter<Uint8Array>;
  #waiting: Uint8Array[] = [];

  constructor(stream: WritableStream<Uint8Array>) {
    this.#writer = stream.getWriter();
    this.#writer.closed.catch(() => {});
  }

  add(kind: number, number: number, data: Uint8Array): void {
    const header = new Uint8Array(HEADER);
    header[0] = kind;
    const view = new DataView(header.buffer);
    view.setUint32(4, number);
    view.setUint32(8, data.length);
    if (this.#waiting.length === 0) queueMicrotask(() => this.#send());
    this.#waiting.push(header, data);
  }

  json(kind: number, number: number, value: object): void {
    this.add(kind, number, encoder.encode(JSON.stringify(value)));
  }

  close(): void {
    this.#send();
    this.#writer.close().catch(() => {});
  }

  #send(): void {
    if (this.#waiting.length === 0) return;
    const data = join(this.#waiting);
    this.#waiting = [];
    // If this fails, the link has ended, and its other half says so.
    this.#writer.write(data).catch(() => {});
  }
}

async function* readFrames(stream: ReadableStream<Uint8Array>): AsyncGenerator<Frame> {
  const reader = stream.getReader();
  let rest = EMPTY;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return;
      rest = rest.length ? join([rest, value]) : value;
      while (rest.length >= HEADER) {
        const view = new DataView(rest.buffer, rest.byteOffset, HEADER);
        const end = HEADER + view.getUint32(8);
        if (rest.length < end) break;
        yield { kind: rest[0]!, number: view.getUint32(4), data: rest.subarray(HEADER, end) };
        rest = rest.subarray(end);
      }
    }
  } finally {
    reader.releaseLock();
  }
}

function parse(data: Uint8Array): unknown {
  return JSON.parse(decoder.decode(data));
}

function join(parts: readonly Uint8Array[]): Uint8Array {
  if (parts.length === 1) return parts[0]!;
  const result = new Uint8Array(parts.reduce((sum, { length }) => sum + length, 0));
  let at = 0;
  for (const part of parts) {
    result.set(part, at);
    at += part.length;
  }
  return result;
}
