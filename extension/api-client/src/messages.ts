// Docker's API over a message channel.
//
// The panel and the editor use this to talk to the development proxy (over a WebSocket)
// and later to wci (over a MessagePort). README.md describes the messages.

import { ConnectionError, type ApiRequest, type ApiResponse, type Connection } from './connection.ts';

/** Every message belongs to one request. The client chooses the `id`. */
export type Message =
  // From the client
  | { type: 'request'; id: number; method: ApiRequest['method']; path: string; headers?: Record<string, string>; body?: string; upgrade?: boolean }
  | { type: 'cancel'; id: number }
  // From the server
  | { type: 'response'; id: number; status: number; headers: Record<string, string>; input: boolean }
  | { type: 'error'; id: number; message: string }
  // In both directions: the response body, and the input of an upgraded connection
  | { type: 'data'; id: number; data: Uint8Array }
  | { type: 'end'; id: number }
  | { type: 'more'; id: number; bytes: number };

/** Something that carries messages, in order. */
export interface Channel {
  send(message: Message): void;
  close(): void;
  /** Set by whoever uses the channel. */
  onMessage: (message: Message) => void;
  /** Set by whoever uses the channel. Called once, when no more messages can arrive. */
  onClose: () => void;
}

/**
 * How many bytes one side may send before the other side has read them. Without this
 * limit, a container that prints faster than the panel can draw would fill the memory.
 */
const WINDOW = 256 * 1024;

/** The largest piece of data in one message. A WebSocket server only accepts messages up to some size. */
const PIECE = 64 * 1024;

/** The type of an answer that is one end of a socket. With all others, nobody reads the input after the end of the output. */
const SOCKET = 'application/vnd.cauldron.socket';

/** The client's end of a channel. */
export class MessageConnection implements Connection {
  readonly #channel: Channel;
  readonly #calls = new Map<number, ClientCall>();
  #nextId = 1;
  #closed = false;

  constructor(channel: Channel) {
    this.#channel = channel;
    channel.onMessage = (message) => this.#calls.get(message.id)?.receive(message);
    channel.onClose = () => {
      this.#closed = true;
      for (const call of [...this.#calls.values()]) call.fail(new ConnectionError('The connection was closed'));
    };
  }

  request(request: ApiRequest): Promise<ApiResponse> {
    if (request.signal?.aborted) return Promise.reject(request.signal.reason);
    if (this.#closed) return Promise.reject(new ConnectionError('The connection is closed'));
    const id = this.#nextId++;
    const call = new ClientCall(id, this.#channel, request.signal, () => this.#calls.delete(id));
    this.#calls.set(id, call);
    const { method, path, headers, body, upgrade } = request;
    this.#channel.send({ type: 'request', id, method, path, headers, body, upgrade });
    return call.response;
  }
}

class ClientCall {
  readonly response: Promise<ApiResponse>;
  readonly #id: number;
  readonly #channel: Channel;
  readonly #signal: AbortSignal | undefined;
  readonly #finished: () => void;
  readonly #allowance = new Allowance();
  #body: Incoming | undefined;
  /** Each direction of a socket ends by itself. */
  #isSocket = false;
  #hasEnded = { input: false, output: false };
  #resolve!: (response: ApiResponse) => void;
  #reject!: (reason: unknown) => void;

  constructor(id: number, channel: Channel, signal: AbortSignal | undefined, finished: () => void) {
    this.#id = id;
    this.#channel = channel;
    this.#signal = signal;
    this.#finished = finished;
    this.response = new Promise((resolve, reject) => {
      this.#resolve = resolve;
      this.#reject = reject;
    });
    signal?.addEventListener('abort', this.#abort);
  }

  receive(message: Message): void {
    switch (message.type) {
      case 'response':
        this.#body = new Incoming(
          (bytes) => this.#channel.send({ type: 'more', id: this.#id, bytes }),
          () => this.#cancel(new ConnectionError('The connection is closed')),
        );
        this.#isSocket = message.input && message.headers['content-type'] === SOCKET;
        this.#resolve({
          status: message.status,
          headers: message.headers,
          body: this.#body.stream,
          input: message.input ? this.#input() : undefined,
        });
        break;
      case 'data':
        this.#body?.push(message.data);
        break;
      case 'more':
        this.#allowance.add(message.bytes);
        break;
      case 'end':
        this.#body?.end();
        this.#hasEnded.output = true;
        if (!this.#isSocket || this.#hasEnded.input) this.#finish(new ConnectionError('The program has ended'));
        break;
      case 'error':
        this.fail(new ConnectionError(message.message));
        break;
    }
  }

  fail(reason: unknown): void {
    if (this.#body) this.#body.fail(reason);
    else this.#reject(reason);
    this.#finish(reason);
  }

  readonly #abort = (): void => {
    this.#cancel(this.#signal!.reason);
  };

  #cancel(reason: unknown): void {
    this.#channel.send({ type: 'cancel', id: this.#id });
    this.fail(reason);
  }

  #finish(reason: unknown): void {
    this.#signal?.removeEventListener('abort', this.#abort);
    this.#allowance.stop(reason);
    this.#finished();
  }

  #input(): WritableStream<Uint8Array> {
    return new WritableStream({
      write: (data) => sendData(this.#channel, this.#id, data, this.#allowance),
      close: () => {
        this.#channel.send({ type: 'end', id: this.#id });
        this.#hasEnded.input = true;
        if (this.#hasEnded.output) this.#finish(new ConnectionError('The connection is closed'));
      },
      abort: (reason) => this.#cancel(reason),
    });
  }
}

/** The server's end of a channel: answers every request with the help of `connection`. */
export function serveMessages(channel: Channel, connection: Connection): void {
  const calls = new Map<number, ServerCall>();
  channel.onMessage = (message) => {
    if (message.type === 'request') {
      const call = new ServerCall(message.id, channel);
      calls.set(message.id, call);
      void call.answer(message, connection).finally(() => calls.delete(message.id));
    } else {
      calls.get(message.id)?.receive(message);
    }
  };
  channel.onClose = () => {
    for (const call of calls.values()) call.stop();
  };
}

class ServerCall {
  readonly #id: number;
  readonly #channel: Channel;
  readonly #abort = new AbortController();
  readonly #allowance = new Allowance();
  #input: Incoming | undefined;

  constructor(id: number, channel: Channel) {
    this.#id = id;
    this.#channel = channel;
  }

  async answer(request: Message & { type: 'request' }, connection: Connection): Promise<void> {
    const id = this.#id;
    const { signal } = this.#abort;
    try {
      const { method, path, headers, body, upgrade } = request;
      const response = await connection.request({ method, path, headers, body, upgrade, signal });
      if (response.input) {
        this.#input = new Incoming(
          (bytes) => this.#channel.send({ type: 'more', id, bytes }),
          () => {},
        );
        // When a program stops reading its input, its output can still go on.
        this.#input.stream.pipeTo(response.input).catch(() => {});
      }
      this.#channel.send({ type: 'response', id, status: response.status, headers: response.headers, input: !!response.input });
      for await (const data of response.body) await sendData(this.#channel, id, data, this.#allowance);
      this.#channel.send({ type: 'end', id });
    } catch (error) {
      if (!signal.aborted) this.#channel.send({ type: 'error', id, message: error instanceof Error ? error.message : String(error) });
    } finally {
      this.stop();
    }
  }

  receive(message: Message): void {
    switch (message.type) {
      case 'data':
        this.#input?.push(message.data);
        break;
      case 'end':
        this.#input?.end();
        break;
      case 'more':
        this.#allowance.add(message.bytes);
        break;
      case 'cancel':
        this.stop();
        break;
    }
  }

  stop(): void {
    const reason = new ConnectionError('The request was cancelled');
    this.#abort.abort(reason);
    this.#allowance.stop(reason);
    this.#input?.fail(reason);
  }
}

/** Sends data in pieces, and only as fast as the other side reads it. */
async function sendData(channel: Channel, id: number, data: Uint8Array, allowance: Allowance): Promise<void> {
  for (let at = 0; at < data.byteLength; at += PIECE) {
    const piece = data.subarray(at, at + PIECE);
    await allowance.take(piece.byteLength);
    channel.send({ type: 'data', id, data: piece });
  }
}

/** Turns `data` messages into a stream, and tells the sender how much of it has been read. */
class Incoming {
  readonly stream: ReadableStream<Uint8Array>;
  readonly #report: (bytes: number) => void;
  #controller!: ReadableStreamDefaultController<Uint8Array>;
  #open = true;
  #received = 0;
  #reported = 0;

  constructor(report: (bytes: number) => void, cancelled: () => void) {
    this.#report = report;
    this.stream = new ReadableStream<Uint8Array>(
      {
        start: (controller) => {
          this.#controller = controller;
        },
        // Called after data was read from the stream.
        pull: (controller) => {
          const waiting = WINDOW - controller.desiredSize!;
          const unreported = this.#received - waiting - this.#reported;
          if (unreported >= WINDOW / 4) {
            this.#reported += unreported;
            report(unreported);
          }
        },
        cancel: () => {
          this.#open = false;
          cancelled();
        },
      },
      { highWaterMark: WINDOW, size: (chunk) => chunk.byteLength },
    );
  }

  push(data: Uint8Array): void {
    this.#received += data.byteLength;
    if (this.#open) this.#controller.enqueue(data);
    // Nobody reads this any more. Let the sender carry on instead of waiting forever.
    else this.#report(data.byteLength);
  }

  end(): void {
    if (this.#open) this.#controller.close();
    this.#open = false;
  }

  fail(reason: unknown): void {
    if (this.#open) this.#controller.error(reason);
    this.#open = false;
  }
}

/** How much one side may still send. */
class Allowance {
  #bytes = WINDOW;
  #stopped: { reason: unknown } | undefined;
  #wake = (): void => {};

  add(bytes: number): void {
    this.#bytes += bytes;
    this.#wake();
  }

  stop(reason: unknown): void {
    this.#stopped ??= { reason };
    this.#wake();
  }

  /** Waits until there is something left, and then uses it. */
  async take(bytes: number): Promise<void> {
    while (this.#bytes <= 0 && !this.#stopped) await new Promise<void>((resolve) => (this.#wake = resolve));
    if (this.#stopped) throw this.#stopped.reason;
    this.#bytes -= bytes;
  }
}

/** Messages as they are, between two parts of the extension. */
export function messagePortChannel(port: MessagePort): Channel {
  const channel: Channel = {
    send(message) {
      if (message.type === 'data') {
        // Hands over a copy, because the original can be part of a larger buffer that the sender
        // still needs. This way it is also a copy when the data is a Buffer from Node.
        const data = new Uint8Array(message.data);
        port.postMessage({ ...message, data }, [data.buffer]);
      } else {
        port.postMessage(message);
      }
    },
    close: () => port.close(),
    onMessage: () => {},
    onClose: () => {},
  };
  port.addEventListener('message', (event) => channel.onMessage(event.data));
  port.addEventListener('close', () => channel.onClose());
  port.start();
  return channel;
}

/** Undefined if it is not a message. The other side of a WebSocket can send anything. */
function parseMessage(text: string): Message | undefined {
  try {
    const message = JSON.parse(text);
    return typeof message?.type === 'string' && typeof message.id === 'number' ? message : undefined;
  } catch {
    return undefined;
  }
}

/** `data` travels as a binary message that starts with the 4-byte id, and the rest as JSON. */
export function webSocketChannel(socket: WebSocket): Channel {
  socket.binaryType = 'arraybuffer';
  const channel: Channel = {
    send(message) {
      if (socket.readyState !== socket.OPEN) return;
      if (message.type === 'data') {
        const frame = new Uint8Array(4 + message.data.byteLength);
        new DataView(frame.buffer).setUint32(0, message.id);
        frame.set(message.data, 4);
        socket.send(frame);
      } else {
        socket.send(JSON.stringify(message));
      }
    },
    close: () => socket.close(),
    onMessage: () => {},
    onClose: () => {},
  };
  socket.addEventListener('message', ({ data }: MessageEvent<string | ArrayBuffer>) => {
    const message = typeof data === 'string' ? parseMessage(data) : data.byteLength > 4 ? ({ type: 'data', id: new DataView(data).getUint32(0), data: new Uint8Array(data, 4) } as const) : undefined;
    if (message) channel.onMessage(message);
    else socket.close();
  });
  socket.addEventListener('close', () => channel.onClose());
  return channel;
}
