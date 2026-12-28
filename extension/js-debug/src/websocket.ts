// A client for the WebSocket of Node's inspector.

const encoder = new TextEncoder();

/** What a connection to a port gives. */
export interface Streams {
  readable: ReadableStream<Uint8Array>;
  writable: WritableStream<Uint8Array>;
}

/** The kinds of frames. */
const CONTINUATION = 0;
const TEXT = 1;
const CLOSE = 8;
const PING = 9;
const PONG = 10;

export class WebSocketClient {
  onMessage: (text: string) => void = () => {};
  onClose: () => void = () => {};
  readonly #writer: WritableStreamDefaultWriter<Uint8Array>;
  readonly #reader: ReadableStreamDefaultReader<Uint8Array>;
  /** What has arrived and is not a whole frame yet. */
  #waiting: Uint8Array = new Uint8Array();
  #pieces: Uint8Array[] = [];

  private constructor({ readable, writable }: Streams) {
    this.#writer = writable.getWriter();
    this.#reader = readable.getReader();
  }

  /** `path` is the part of the address after the port. */
  static async open(streams: Streams, path: string): Promise<WebSocketClient> {
    const client = new WebSocketClient(streams);
    const key = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(16))));
    // Node only lets clients in that call it `localhost` or by its address.
    const head = [`GET ${path} HTTP/1.1`, 'Host: localhost', 'Upgrade: websocket', 'Connection: Upgrade', `Sec-WebSocket-Key: ${key}`, 'Sec-WebSocket-Version: 13', '', ''];
    await client.#writer.write(encoder.encode(head.join('\r\n')));
    const answer = await client.#readHead();
    if (!/^HTTP\/1\.1 101 /.test(answer)) {
      client.close();
      throw new Error(`The program does not let the debugger in: ${answer.split('\r\n')[0]}`);
    }
    void client.#read();
    return client;
  }

  async #readHead(): Promise<string> {
    for (;;) {
      const text = new TextDecoder('latin1').decode(this.#waiting);
      const end = text.indexOf('\r\n\r\n');
      if (end >= 0) {
        this.#waiting = this.#waiting.subarray(end + 4);
        return text.slice(0, end);
      }
      if (!(await this.#more())) throw new Error('The program has ended');
    }
  }

  async #more(): Promise<boolean> {
    const { value, done } = await this.#reader.read();
    if (done) return false;
    if (this.#waiting.length === 0) this.#waiting = value;
    else {
      const both = new Uint8Array(this.#waiting.length + value.length);
      both.set(this.#waiting);
      both.set(value, this.#waiting.length);
      this.#waiting = both;
    }
    return true;
  }

  async #read(): Promise<void> {
    try {
      do {
        while (this.#takeFrame());
      } while (await this.#more());
    } catch {
      // The container is gone.
    }
    this.onClose();
  }

  /** Returns false if there is no whole frame yet. */
  #takeFrame(): boolean {
    const data = this.#waiting;
    if (data.length < 2) return false;
    const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
    const [isLast, kind] = [(data[0]! & 0x80) !== 0, data[0]! & 0x0f];
    let length = data[1]! & 0x7f;
    let start = 2;
    if (length === 126) {
      if (data.length < 4) return false;
      length = view.getUint16(2);
      start = 4;
    } else if (length === 127) {
      if (data.length < 10) return false;
      length = Number(view.getBigUint64(2));
      start = 10;
    }
    if (data.length < start + length) return false;
    const payload = data.subarray(start, start + length);
    this.#waiting = data.subarray(start + length);
    if (kind === PING) this.#send(PONG, payload);
    else if (kind === CLOSE) this.close();
    else if (kind === TEXT || kind === CONTINUATION) {
      if (!isLast || this.#pieces.length) this.#pieces.push(payload);
      if (isLast) {
        const decoder = new TextDecoder();
        const text = this.#pieces.length ? this.#pieces.map((piece) => decoder.decode(piece, { stream: true })).join('') + decoder.decode() : decoder.decode(payload);
        this.#pieces = [];
        this.onMessage(text);
      }
    }
    return true;
  }

  send(text: string): void {
    this.#send(TEXT, encoder.encode(text));
  }

  #send(kind: number, payload: Uint8Array): void {
    const { length } = payload;
    const start = length < 126 ? 2 : length < 65536 ? 4 : 10;
    const frame = new Uint8Array(start + 4 + length);
    const view = new DataView(frame.buffer);
    frame[0] = 0x80 | kind;
    // Clients have to mask what they send, against confused proxies. There are none here, and with a mask of zeros
    // the text stays as it is.
    frame[1] = 0x80 | (length < 126 ? length : length < 65536 ? 126 : 127);
    if (start === 4) view.setUint16(2, length);
    if (start === 10) view.setBigUint64(2, BigInt(length));
    frame.set(payload, start + 4);
    this.#writer.write(frame).catch(() => {});
  }

  close(): void {
    this.#writer.close().catch(() => {});
    this.#reader.cancel().catch(() => {});
  }
}
