// WebSockets (RFC 6455) to servers in containers, and from programs there to the editor. App previews
// need the first kind, because a service worker does not see the WebSockets of its pages.

import { ByteQueue } from './byte-queue.ts';
import { HttpError, toBytes, valueOf, type HeaderList, type HttpClient, type Wire } from './http.ts';
import { sha1 } from './sha1.ts';

const OPCODE = { continuation: 0, text: 1, binary: 2, close: 8, ping: 9, pong: 10 } as const;

/** For a connection that was closed without a code, and for one that broke. Neither is ever sent. */
const NO_CODE = 1005;
const BROKEN = 1006;

const MAX_MESSAGE = 256 * 1024 * 1024;
/** How long the other end may take to confirm the end. */
const CLOSE_TIMEOUT = 2000;

export interface SocketRequest {
  /** Path and query. */
  target: string;
  /** Such as `Host`, `Origin` and `Cookie`. */
  headers: HeaderList;
  protocols: readonly string[];
  signal?: AbortSignal;
}

export interface SocketEvents {
  /** The other end has to wait until this is done. */
  onMessage(data: string | Uint8Array): void | Promise<void>;
  /** Called once. */
  onClose(code: number, reason: string, isClean: boolean): void;
}

/** The other end broke the rules. `code` says which one. */
class ProtocolError extends Error {
  readonly code: number;

  constructor(code: number, message: string) {
    super(message);
    this.code = code;
  }
}

export class WebSocketConnection {
  /** What the server chose, or an empty text. */
  readonly protocol: string;
  readonly #wire: Wire;
  /** Whether the other end is the client. */
  readonly #isServer: boolean;
  #isClosing = false;
  #isOver = false;
  #events: SocketEvents | null = null;
  /** The answer to the last ping, while the one before is still on its way. */
  #nextPong: Uint8Array | null = null;
  #isPonging = false;

  /** Connects to a server. Fails if that one does not want to. */
  static async open(http: HttpClient, { target, headers, protocols, signal }: SocketRequest): Promise<WebSocketConnection> {
    const key = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(16))));
    const all: HeaderList = [...headers, ['Upgrade', 'websocket'], ['Sec-WebSocket-Version', '13'], ['Sec-WebSocket-Key', key]];
    if (protocols.length) all.push(['Sec-WebSocket-Protocol', protocols.join(', ')]);
    const { response, connection } = await http.upgrade({ method: 'GET', target, headers: all, signal });
    if (!connection) {
      await response.body?.cancel();
      throw new Error(`The server answered with ${response.status} ${response.statusText}`.trim());
    }
    const accepted = valueOf(response.headers, 'sec-websocket-accept');
    const protocol = valueOf(response.headers, 'sec-websocket-protocol') ?? '';
    const isFine = accepted === acceptKey(key)
      && valueOf(response.headers, 'upgrade')?.toLowerCase() === 'websocket'
      && !valueOf(response.headers, 'sec-websocket-extensions')
      && (protocol === '' || protocols.includes(protocol));
    if (!isFine) {
      connection.reset();
      throw new Error('The server did not agree to a WebSocket');
    }
    return new WebSocketConnection(connection, protocol, false);
  }

  /** Agrees to the request of a client, and to the first protocol that it names. */
  static async accept(wire: Wire, headers: HeaderList): Promise<WebSocketConnection> {
    const key = valueOf(headers, 'sec-websocket-key');
    if (!key || valueOf(headers, 'sec-websocket-version') !== '13') throw new HttpError('This is not a request for a WebSocket');
    const [protocol = ''] = (valueOf(headers, 'sec-websocket-protocol') ?? '').split(',').map((name) => name.trim());
    const lines = ['HTTP/1.1 101 Switching Protocols', 'Upgrade: websocket', 'Connection: Upgrade', `Sec-WebSocket-Accept: ${acceptKey(key)}`];
    if (protocol) lines.push(`Sec-WebSocket-Protocol: ${protocol}`);
    await wire.send(toBytes(`${lines.join('\r\n')}\r\n\r\n`));
    return new WebSocketConnection(wire, protocol, true);
  }

  private constructor(wire: Wire, protocol: string, isServer: boolean) {
    this.#wire = wire;
    this.protocol = protocol;
    this.#isServer = isServer;
  }

  /** Starts to read. Call it once. */
  listen(events: SocketEvents): void {
    this.#events = events;
    void this.#read();
  }

  /** Resolves to the number of bytes when the program has room for more. */
  async send(data: string | Uint8Array): Promise<number> {
    const isText = typeof data === 'string';
    const bytes = isText ? new TextEncoder().encode(data) : data;
    if (!this.#isClosing && !this.#isOver) await this.#write(isText ? OPCODE.text : OPCODE.binary, bytes);
    return bytes.length;
  }

  close(code: number = NO_CODE, reason = ''): void {
    if (this.#isClosing || this.#isOver) return;
    const payload = closePayload(code, reason);
    this.#isClosing = true;
    void this.#write(OPCODE.close, payload);
    setTimeout(() => this.#finish(BROKEN, '', false), CLOSE_TIMEOUT);
  }

  async #write(opcode: number, payload: Uint8Array): Promise<void> {
    // If this fails, reading fails too, and that ends everything.
    await this.#wire.send(this.#isServer ? plainFrame(opcode, payload) : maskedFrame(opcode, payload)).catch(() => {});
  }

  /** Who sends pings without reading the answers must not make them pile up. The last one is enough. */
  async #pong(payload: Uint8Array): Promise<void> {
    this.#nextPong = payload;
    if (this.#isPonging) return;
    this.#isPonging = true;
    for (let next; (next = this.#nextPong); ) {
      this.#nextPong = null;
      await this.#write(OPCODE.pong, next);
    }
    this.#isPonging = false;
  }

  async #read(): Promise<void> {
    const reader = new MessageReader(this.#isServer);
    try {
      for (let bytes; (bytes = await this.#wire.some()); ) {
        for (const { opcode, payload } of reader.read(bytes)) {
          if (this.#isOver) return;
          if (opcode === OPCODE.text) await this.#events!.onMessage(decodeText(payload));
          else if (opcode === OPCODE.binary) await this.#events!.onMessage(payload);
          else if (opcode === OPCODE.ping) void this.#pong(payload);
          else if (opcode === OPCODE.close) return await this.#confirmEnd(payload);
        }
      }
    } catch (error) {
      if (error instanceof ProtocolError) await this.#write(OPCODE.close, closePayload(error.code, error.message));
    }
    this.#finish(BROKEN, '', false);
  }

  async #confirmEnd(payload: Uint8Array): Promise<void> {
    if (payload.length === 1) throw new ProtocolError(1002, 'A close code is cut off');
    const code = payload.length ? (payload[0]! << 8) | payload[1]! : NO_CODE;
    const reason = decodeText(payload.subarray(2));
    if (!this.#isClosing) await this.#write(OPCODE.close, closePayload(code));
    this.#finish(code, reason, true);
  }

  #finish(code: number, reason: string, isClean: boolean): void {
    if (this.#isOver) return;
    this.#isOver = true;
    // The other end gets the last frame first, and then the end.
    if (isClean) this.#wire.end();
    else this.#wire.reset();
    this.#events?.onClose(code, reason, isClean);
  }
}

/** What the server has to answer to a key. */
function acceptKey(key: string): string {
  const text = new TextEncoder().encode(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`);
  return btoa(String.fromCharCode(...sha1(text)));
}

// --- Messages ----------------------------------------------------------------------

interface Message {
  opcode: number;
  payload: Uint8Array;
}

/** Puts messages together from the bytes of a connection. */
class MessageReader {
  /** What clients send has a mask, and what servers send has none. */
  readonly #isMasked: boolean;
  readonly #queue = new ByteQueue();
  /** The message that has not ended yet. `bytes` can be longer than what is there of it. */
  #open: { opcode: number; bytes: Uint8Array; size: number } | null = null;

  constructor(isMasked: boolean) {
    this.#isMasked = isMasked;
  }

  /** Adds bytes, and returns the messages that are complete now. */
  *read(bytes: Uint8Array): Generator<Message> {
    this.#queue.push(bytes);
    for (let frame; (frame = this.#frame()); ) {
      const message = this.#message(frame);
      if (message) yield message;
    }
  }

  #frame(): (Message & { isLast: boolean }) | null {
    const queue = this.#queue;
    if (queue.length < 2) return null;
    const [first, second] = [queue.at(0), queue.at(1)];
    const opcode = first & 15;
    const isLast = (first & 0x80) !== 0;
    const isMasked = (second & 0x80) !== 0;
    const short = second & 0x7f;
    if (first & 0x70) throw new ProtocolError(1002, 'A frame uses an extension that nobody asked for');
    if (isMasked !== this.#isMasked) throw new ProtocolError(1002, `A frame from the ${this.#isMasked ? 'client has no' : 'server has a'} mask`);
    if (opcode >= 8 && (!isLast || short > 125)) throw new ProtocolError(1002, 'A control frame is too long or in pieces');
    const lengthSize = short === 126 ? 2 : short === 127 ? 8 : 0;
    const headerSize = 2 + lengthSize + (this.#isMasked ? 4 : 0);
    if (queue.length < headerSize) return null;
    let length = lengthSize ? 0 : short;
    for (let i = 0; i < lengthSize; i++) length = length * 256 + queue.at(2 + i);
    if (length + (this.#open?.size ?? 0) > MAX_MESSAGE) throw new ProtocolError(1009, 'The message is too large');
    if (queue.length < headerSize + length) return null;
    const header = queue.take(headerSize);
    const payload = queue.take(length);
    if (this.#isMasked) for (let i = 0; i < length; i++) payload[i]! ^= header[headerSize - 4 + (i & 3)]!;
    return { opcode, isLast, payload };
  }

  #message({ opcode, isLast, payload }: Message & { isLast: boolean }): Message | null {
    const open = this.#open;
    if (opcode >= OPCODE.close && opcode <= OPCODE.pong) return { opcode, payload };
    if (opcode > OPCODE.binary) throw new ProtocolError(1002, `There is no frame type ${opcode}`);
    if ((opcode === OPCODE.continuation) !== (open !== null)) throw new ProtocolError(1002, 'The parts of a message are out of order');
    if (!open && isLast) return { opcode, payload };
    // In one piece from the start, because a message can have millions of tiny parts.
    const { opcode: kind, bytes, size } = open ?? { opcode, bytes: new Uint8Array(0), size: 0 };
    const total = size + payload.length;
    const whole = total <= bytes.length ? bytes : new Uint8Array(Math.max(total, 2 * bytes.length));
    if (whole !== bytes) whole.set(bytes.subarray(0, size));
    whole.set(payload, size);
    this.#open = isLast ? null : { opcode: kind, bytes: whole, size: total };
    return isLast ? { opcode: kind, payload: whole.subarray(0, total) } : null;
  }
}

function decodeText(bytes: Uint8Array): string {
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new ProtocolError(1007, 'A text is not UTF-8');
  }
}

/** What a server sends. */
function plainFrame(opcode: number, payload: Uint8Array): Uint8Array {
  const { length } = payload;
  const lengthSize = length < 126 ? 0 : length < 65536 ? 2 : 8;
  const frame = new Uint8Array(2 + lengthSize + length);
  frame[0] = 0x80 | opcode;
  frame[1] = lengthSize === 0 ? length : lengthSize === 2 ? 126 : 127;
  const view = new DataView(frame.buffer);
  if (lengthSize === 2) view.setUint16(2, length);
  if (lengthSize === 8) view.setBigUint64(2, BigInt(length));
  frame.set(payload, 2 + lengthSize);
  return frame;
}

/** Clients have to change what they send with a random number, so that old proxies do not mistake it for HTTP. */
function maskedFrame(opcode: number, payload: Uint8Array): Uint8Array {
  const { length } = payload;
  const lengthSize = length < 126 ? 0 : length < 65536 ? 2 : 8;
  // The payload starts at a multiple of 4, so that it can be changed 4 bytes at a time.
  const start = (2 + lengthSize + 4 + 3) & ~3;
  const frame = new Uint8Array(start + ((length + 3) & ~3));
  const header = start - (2 + lengthSize + 4);
  frame[header] = 0x80 | opcode;
  frame[header + 1] = 0x80 | (lengthSize === 0 ? length : lengthSize === 2 ? 126 : 127);
  const view = new DataView(frame.buffer);
  if (lengthSize === 2) view.setUint16(header + 2, length);
  if (lengthSize === 8) view.setBigUint64(header + 2, BigInt(length));
  crypto.getRandomValues(frame.subarray(start - 4, start));
  frame.set(payload, start);
  const words = new Int32Array(frame.buffer);
  const mask = words[start / 4 - 1]!;
  for (let i = start / 4; i < words.length; i++) words[i]! ^= mask;
  return frame.subarray(header, start + length);
}

function closePayload(code: number, reason = ''): Uint8Array {
  if (code === NO_CODE) return new Uint8Array(0);
  const bytes = new Uint8Array(125);
  bytes[0] = code >> 8;
  bytes[1] = code & 255;
  return bytes.subarray(0, 2 + new TextEncoder().encodeInto(reason, bytes.subarray(2)).written);
}
