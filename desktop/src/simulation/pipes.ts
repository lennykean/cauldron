// What programs read from and write to: pipes, terminals and the engine.

import type { TerminalSize } from '../../../machine/src/types.ts';

/** How much a pipe holds before the writer has to wait, as in Linux. */
const PIPE_SIZE = 64 * 1024;

export interface Input {
  /** The next piece, or null at the end. */
  read(): Promise<Uint8Array | null>;
}

/** Several processes can have the same output. It ends when all of them have closed it. */
export interface Output {
  write(data: Uint8Array): Promise<void>;
  open(): void;
  close(): void;
}

/** Nobody reads from this pipe any more. The writer gets SIGPIPE. */
export class BrokenPipe extends Error {}

/** Pieces in order, with a limit for what can wait. */
class Queue<T extends { data: Uint8Array }> {
  #items: T[] = [];
  #size = 0;
  #ended = false;
  #broken = false;
  #changed = Promise.withResolvers<void>();

  async push(item: T): Promise<void> {
    while (this.#size >= PIPE_SIZE && !this.#broken) await this.#changed.promise;
    if (this.#broken) throw new BrokenPipe();
    if (this.#ended) return;
    this.#items.push(item);
    this.#size += item.data.length;
    this.#change();
  }

  async next(): Promise<T | null> {
    while (this.#items.length === 0) {
      if (this.#ended) return null;
      await this.#changed.promise;
    }
    const item = this.#items.shift()!;
    this.#size -= item.data.length;
    this.#change();
    return item;
  }

  end(): void {
    this.#ended = true;
    this.#change();
  }

  /** Nobody wants the rest. */
  break(): void {
    this.#broken = true;
    this.#items = [];
    this.#size = 0;
    this.#change();
  }

  #change(): void {
    this.#changed.resolve();
    this.#changed = Promise.withResolvers();
  }
}

export class Pipe implements Input, Output {
  readonly #queue = new Queue<{ data: Uint8Array }>();
  #writers = 0;

  async read(): Promise<Uint8Array | null> {
    return (await this.#queue.next())?.data ?? null;
  }

  async write(data: Uint8Array): Promise<void> {
    if (data.length > 0) await this.#queue.push({ data });
  }

  open(): void {
    this.#writers++;
  }

  close(): void {
    if (--this.#writers === 0) this.#queue.end();
  }

  /** The reader has ended. */
  break(): void {
    this.#queue.break();
  }
}

/** Input that has a fixed text, or nothing at all. */
export class TextInput implements Input {
  #data: Uint8Array | null;

  constructor(data: Uint8Array | string | null = null) {
    this.#data = typeof data === 'string' ? new TextEncoder().encode(data) : data;
  }

  async read(): Promise<Uint8Array | null> {
    const data = this.#data;
    this.#data = null;
    return data?.length ? data : null;
  }
}

/** Calls a function with each piece: for files, for /dev/null, and to collect text. */
export class FunctionOutput implements Output {
  readonly #write: (data: Uint8Array) => void;

  constructor(write: (data: Uint8Array) => void = () => {}) {
    this.#write = write;
  }

  async write(data: Uint8Array): Promise<void> {
    this.#write(data);
  }

  open(): void {}
  close(): void {}
}

export interface OutputPiece {
  stream: 'stdout' | 'stderr';
  data: Uint8Array;
  /** How many bytes came before it, in both streams together. */
  at: number;
}

/** Output that goes to the engine: both streams in the order in which they were written. */
export class EngineOutput {
  readonly stdout: Output;
  readonly stderr: Output;
  readonly #queue = new Queue<OutputPiece>();
  #writers = 0;
  #written = 0;

  constructor() {
    this.stdout = this.#stream('stdout');
    this.stderr = this.#stream('stderr');
  }

  next(): Promise<OutputPiece | null> {
    return this.#queue.next();
  }

  #stream(stream: OutputPiece['stream']): Output {
    return {
      write: async (data) => {
        if (data.length === 0) return;
        const at = this.#written;
        this.#written += data.length;
        await this.#queue.push({ stream, data, at });
      },
      open: () => void this.#writers++,
      close: () => {
        if (--this.#writers === 0) this.#queue.end();
      },
    };
  }
}

const KEYS = { interrupt: 3, end: 4, backspace: 8, enter: 13, clear: 21, erase: 127 };

/**
 * A terminal between a user and programs. As in Linux, it shows what is typed, and hands over
 * complete lines.
 */
export class Terminal implements Input, Output {
  size: TerminalSize;
  /** What Ctrl-C does. */
  onInterrupt: (() => void) | null = null;
  readonly #output: Output;
  readonly #input = new Queue<{ data: Uint8Array }>();
  readonly #decoder = new TextDecoder();
  readonly #encoder = new TextEncoder();
  #line = '';

  constructor(size: TerminalSize, output: Output) {
    this.size = size;
    this.#output = output;
  }

  /** A line. Ctrl-D on an empty line is the end, but only once. */
  async read(): Promise<Uint8Array | null> {
    const line = await this.#input.next();
    return line?.data.length ? line.data : null;
  }

  async write(data: Uint8Array): Promise<void> {
    if (!data.includes(10)) return this.#output.write(data);
    const bytes: number[] = [];
    for (const byte of data) {
      if (byte === 10 && bytes.at(-1) !== 13) bytes.push(13);
      bytes.push(byte);
    }
    await this.#output.write(Uint8Array.from(bytes));
  }

  open(): void {
    this.#output.open();
  }

  close(): void {
    this.#output.close();
  }

  /** The user has closed the terminal. */
  end(): void {
    this.#input.end();
  }

  /** What the user types. */
  async type(data: Uint8Array): Promise<void> {
    for (const char of this.#decoder.decode(data, { stream: true })) {
      const code = char.charCodeAt(0);
      if (code === KEYS.interrupt) {
        this.#line = '';
        this.#show('^C');
        this.onInterrupt?.();
      } else if (code === KEYS.end) {
        await this.#send('');
      } else if (code === KEYS.enter || char === '\n') {
        this.#show('\r\n');
        await this.#send('\n');
      } else if (code === KEYS.erase || code === KEYS.backspace) {
        if (this.#line === '') continue;
        this.#line = [...this.#line].slice(0, -1).join('');
        this.#show('\b \b');
      } else if (code === KEYS.clear) {
        this.#show('\b \b'.repeat([...this.#line].length));
        this.#line = '';
      } else {
        this.#line += char;
        this.#show(code < 32 && char !== '\t' ? `^${String.fromCharCode(code + 64)}` : char);
      }
    }
  }

  #show(text: string): void {
    void this.#output.write(this.#encoder.encode(text)).catch(() => {});
  }

  async #send(end: string): Promise<void> {
    const line = this.#line + end;
    this.#line = '';
    await this.#input.push({ data: this.#encoder.encode(line) });
  }
}
